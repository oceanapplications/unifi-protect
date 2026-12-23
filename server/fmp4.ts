/**
 * Minimal streaming parser for fragmented MP4 as produced by
 * `ffmpeg -f mp4 -movflags frag_keyframe+empty_moov+default_base_moof`.
 *
 * Emits the init segment (ftyp+moov) once, then one media fragment (moof+mdat)
 * at a time, with enough metadata for live fan-out (keyframe flag, timing).
 */

export interface InitSegment {
  data: Buffer;
  mime: string;
  width: number;
  height: number;
  timescale: number;
}

export interface Fragment {
  data: Buffer;
  keyframe: boolean;
  /** Decode time of the first sample, in seconds. */
  start: number;
  /** Duration of the fragment, in seconds (0 if unknown). */
  duration: number;
  samples: number;
}

export class Fmp4Parser {
  private buf: Buffer = Buffer.alloc(0) as Buffer;
  private initParts: Buffer[] = [];
  private pendingMoof: Buffer | null = null;
  private init: InitSegment | null = null;

  onInit: (init: InitSegment) => void = () => {};
  onFragment: (frag: Fragment) => void = () => {};

  push(chunk: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let offset = 0;
    while (this.buf.length - offset >= 8) {
      let size = this.buf.readUInt32BE(offset);
      const type = this.buf.toString('latin1', offset + 4, offset + 8);
      if (size === 1) {
        if (this.buf.length - offset < 16) break;
        size = Number(this.buf.readBigUInt64BE(offset + 8));
      } else if (size === 0) {
        break; // box extends to end of stream; never happens for fragments
      }
      if (size < 8) throw new Error(`invalid mp4 box size ${size}`);
      if (this.buf.length - offset < size) break;
      const box = this.buf.subarray(offset, offset + size);
      offset += size;
      this.handleBox(type, Buffer.from(box));
    }
    this.buf = offset >= this.buf.length ? Buffer.alloc(0) : this.buf.subarray(offset);
  }

  private handleBox(type: string, box: Buffer) {
    if (!this.init) {
      if (type === 'ftyp') {
        this.initParts = [box];
      } else if (type === 'moov') {
        this.initParts.push(box);
        const data = Buffer.concat(this.initParts);
        this.init = { data, ...describeMoov(box) };
        this.onInit(this.init);
      }
      return;
    }
    if (type === 'moof') {
      this.pendingMoof = box;
    } else if (type === 'mdat' && this.pendingMoof) {
      const info = describeMoof(this.pendingMoof, this.init.timescale);
      this.onFragment({ data: Buffer.concat([this.pendingMoof, box]), ...info });
      this.pendingMoof = null;
    }
  }
}

/** Find the first child box of `type` within `buf[start, end)`. Returns [contentStart, boxEnd]. */
function findBox(buf: Buffer, type: string, start = 0, end = buf.length): [number, number] | null {
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const t = buf.toString('latin1', off + 4, off + 8);
    let header = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(off + 8));
      header = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header) return null;
    if (t === type) return [off + header, Math.min(off + size, end)];
    off += size;
  }
  return null;
}

function findPath(buf: Buffer, path: string[], start = 0, end = buf.length): [number, number] | null {
  let range: [number, number] | null = [start, end];
  for (const type of path) {
    range = findBox(buf, type, range[0], range[1]);
    if (!range) return null;
  }
  return range;
}

const hex = (n: number) => n.toString(16).padStart(2, '0');

function describeMoov(moov: Buffer): Omit<InitSegment, 'data'> {
  const trak = findPath(moov, ['trak'], 8);
  let width = 0;
  let height = 0;
  let timescale = 90000;
  let codec = 'avc1.640028';
  if (trak) {
    const tkhd = findBox(moov, 'tkhd', trak[0], trak[1]);
    if (tkhd) {
      width = moov.readUInt32BE(tkhd[1] - 8) >>> 16;
      height = moov.readUInt32BE(tkhd[1] - 4) >>> 16;
    }
    const mdhd = findPath(moov, ['mdia', 'mdhd'], trak[0], trak[1]);
    if (mdhd) {
      const version = moov[mdhd[0]];
      timescale = moov.readUInt32BE(mdhd[0] + (version === 1 ? 20 : 12));
    }
    const stsd = findPath(moov, ['mdia', 'minf', 'stbl', 'stsd'], trak[0], trak[1]);
    if (stsd) {
      // stsd: version/flags(4) entry_count(4), then sample entries.
      const entryStart = stsd[0] + 8;
      const entryType = moov.toString('latin1', entryStart + 4, entryStart + 8);
      const entrySize = moov.readUInt32BE(entryStart);
      // Visual sample entry header is 78 bytes after the 8-byte box header.
      const childStart = entryStart + 8 + 78;
      const childEnd = entryStart + entrySize;
      if (entryType === 'avc1' || entryType === 'avc3') {
        const avcC = findBox(moov, 'avcC', childStart, childEnd);
        if (avcC) codec = `${entryType}.${hex(moov[avcC[0] + 1])}${hex(moov[avcC[0] + 2])}${hex(moov[avcC[0] + 3])}`;
      } else if (entryType === 'hvc1' || entryType === 'hev1') {
        const hvcC = findBox(moov, 'hvcC', childStart, childEnd);
        if (hvcC) {
          const b1 = moov[hvcC[0] + 1];
          const profileSpace = ['', 'A', 'B', 'C'][b1 >> 6];
          const tier = b1 & 0x20 ? 'H' : 'L';
          const profile = b1 & 0x1f;
          // compatibility flags are stored bit-reversed in the codec string
          let compat = moov.readUInt32BE(hvcC[0] + 2);
          let rev = 0;
          for (let i = 0; i < 32; i++) {
            rev = (rev << 1) | (compat & 1);
            compat >>>= 1;
          }
          const level = moov[hvcC[0] + 12];
          const constraints: string[] = [];
          for (let i = 0; i < 6; i++) constraints.push(hex(moov[hvcC[0] + 6 + i]).toUpperCase());
          while (constraints.length && constraints[constraints.length - 1] === '00') constraints.pop();
          codec = [entryType, `${profileSpace}${profile}`, (rev >>> 0).toString(16), `${tier}${level}`, ...constraints].join('.');
        }
      } else {
        codec = entryType;
      }
    }
  }
  return { mime: `video/mp4; codecs="${codec}"`, width, height, timescale };
}

function describeMoof(moof: Buffer, timescale: number): Omit<Fragment, 'data'> {
  let keyframe = false;
  let start = 0;
  let duration = 0;
  let samples = 0;
  const traf = findBox(moof, 'traf', 8);
  if (!traf) return { keyframe, start, duration, samples };

  let defaultDuration = 0;
  let defaultFlags: number | null = null;
  const tfhd = findBox(moof, 'tfhd', traf[0], traf[1]);
  if (tfhd) {
    const flags = moof.readUInt32BE(tfhd[0]) & 0xffffff;
    let p = tfhd[0] + 8; // version/flags + track_ID
    if (flags & 0x01) p += 8; // base_data_offset
    if (flags & 0x02) p += 4; // sample_description_index
    if (flags & 0x08) {
      defaultDuration = moof.readUInt32BE(p);
      p += 4;
    }
    if (flags & 0x10) p += 4; // default_sample_size
    if (flags & 0x20) defaultFlags = moof.readUInt32BE(p);
  }

  const tfdt = findBox(moof, 'tfdt', traf[0], traf[1]);
  if (tfdt) {
    const version = moof[tfdt[0]];
    const t = version === 1 ? Number(moof.readBigUInt64BE(tfdt[0] + 4)) : moof.readUInt32BE(tfdt[0] + 4);
    start = t / timescale;
  }

  const trun = findBox(moof, 'trun', traf[0], traf[1]);
  if (trun) {
    const flags = moof.readUInt32BE(trun[0]) & 0xffffff;
    samples = moof.readUInt32BE(trun[0] + 4);
    let p = trun[0] + 8;
    if (flags & 0x01) p += 4; // data_offset
    let firstFlags: number | null = null;
    if (flags & 0x04) {
      firstFlags = moof.readUInt32BE(p);
      p += 4;
    }
    let total = 0;
    for (let i = 0; i < samples; i++) {
      let sampleDuration = defaultDuration;
      let sampleFlags = defaultFlags;
      if (flags & 0x100) {
        sampleDuration = moof.readUInt32BE(p);
        p += 4;
      }
      if (flags & 0x200) p += 4; // size
      if (flags & 0x400) {
        sampleFlags = moof.readUInt32BE(p);
        p += 4;
      }
      if (flags & 0x800) p += 4; // composition offset
      if (i === 0) {
        const f = firstFlags ?? sampleFlags;
        // sample_is_non_sync_sample bit; absent flags means sync.
        keyframe = f === null ? true : (f & 0x10000) === 0;
      }
      total += sampleDuration;
    }
    duration = total / timescale;
  }
  return { keyframe, start, duration, samples };
}
