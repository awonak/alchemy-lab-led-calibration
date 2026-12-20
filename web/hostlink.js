/**
 * hostlink.js — Browser WebSerial client for Hermetic Modular HostLink v1.
 *
 * Implements COBS framing, CRC32 (0xEDB88320), HELLO, GET_LIVE,
 * live BLOB_BEGIN/DATA/COMMIT (target = 0xFF), and REBOOT, plus the
 * 112-byte CalState binary codec matching `src/cal_state.h`.
 */

import { MAX_COLORS, clampByte, clamp } from './color.js';

const PROTO = 0x01;
const RESP_FLAG = 0x80;
const ERR_TYPE = 0xFF;
const TARGET_LIVE = 0xFF;

export const CAL_STATE_SIZE = 16 + MAX_COLORS * 3; // 112 bytes

const CMD = {
  HELLO: 0x01,
  GET_DESCRIPTOR: 0x02,
  BLOB_BEGIN: 0x12,
  BLOB_DATA: 0x13,
  BLOB_COMMIT: 0x14,
  GET_LIVE: 0x20,
  REBOOT: 0x40,
};

const STATUS_NAMES = [
  'ok', 'unsupported', 'bad-args', 'bad-state', 'bad-crc', 'bad-slot',
  'too-large', 'schema-mismatch', 'flash-fail', 'busy', 'frame-error',
];

/* ── CRC32 (reflected 0xEDB88320, matching HostLink + PresetStore) ─────── */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, seed = 0) {
  let crc = (~seed) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = (CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8)) >>> 0;
  }
  return (~crc) >>> 0;
}

/* ── COBS framing ──────────────────────────────────────────────────────── */

export function cobsEncode(input) {
  const out = new Uint8Array(input.length + Math.ceil(input.length / 254) + 2);
  let o = 0;
  let codeAt = o++;
  let code = 1;
  for (let i = 0; i < input.length; i++) {
    if (input[i] === 0) {
      out[codeAt] = code;
      codeAt = o++;
      code = 1;
    } else {
      out[o++] = input[i];
      if (++code === 0xFF) {
        out[codeAt] = code;
        codeAt = o++;
        code = 1;
      }
    }
  }
  out[codeAt] = code;
  return out.subarray(0, o);
}

export function cobsDecode(input) {
  if (input.length === 0) return null;
  const out = new Uint8Array(input.length);
  let o = 0;
  let i = 0;
  while (i < input.length) {
    const code = input[i++];
    if (code === 0) return null;
    const run = code - 1;
    if (i + run > input.length) return null;
    for (let k = 0; k < run; k++) {
      const b = input[i++];
      if (b === 0) return null;
      out[o++] = b;
    }
    if (code !== 0xFF && i < input.length) out[o++] = 0;
  }
  return out.subarray(0, o);
}

function buildFrame(type, seq, body) {
  const dec = new Uint8Array(6 + body.length + 4);
  const dv = new DataView(dec.buffer);
  dec[0] = PROTO;
  dec[1] = type;
  dv.setUint16(2, seq & 0xFFFF, true);
  dv.setUint16(4, body.length, true);
  dec.set(body, 6);
  dv.setUint32(6 + body.length, crc32(dec.subarray(0, 6 + body.length)), true);

  const enc = cobsEncode(dec);
  const wire = new Uint8Array(enc.length + 1);
  wire.set(enc, 0);
  wire[enc.length] = 0x00;
  return wire;
}

function parseDecodedFrame(dec) {
  if (!dec || dec.length < 10) return null;
  if (dec[0] !== PROTO) return null;
  const dv = new DataView(dec.buffer, dec.byteOffset, dec.byteLength);
  const type = dec[1];
  const seq = dv.getUint16(2, true);
  const len = dv.getUint16(4, true);
  if (6 + len + 4 !== dec.length) return null;
  const expectedCrc = dv.getUint32(6 + len, true);
  const actualCrc = crc32(dec.subarray(0, 6 + len));
  if (expectedCrc !== actualCrc) return null;
  return {
    type,
    seq,
    body: dec.subarray(6, 6 + len),
  };
}

/* ── CalState binary codec (matches src/cal_state.h) ───────────────────── */

export function encodeCalState(st) {
  const buf = new Uint8Array(CAL_STATE_SIZE);
  const dv = new DataView(buf.buffer);
  const count = clamp(Math.round(st.colors.length), 1, MAX_COLORS);
  const activeIdx = clamp(Math.round(st.activeIdx), 0, count - 1);

  dv.setUint32(0, (st.hwRev >>> 0), true);
  buf[4] = count;
  buf[5] = activeIdx;
  buf[6] = st.colorMode === 'hsv' ? 1 : 0;
  buf[7] = clamp(Math.round(st.previewMode), 0, 2);
  dv.setFloat32(8, clamp(st.brightness, 0.05, 1.0), true);
  dv.setFloat32(12, clamp(st.dimTest, 0.05, 1.0), true);

  for (let i = 0; i < MAX_COLORS; i++) {
    const c = st.colors[i]?.led || { r: 0x80, g: 0x80, b: 0x80 };
    buf[16 + i * 3 + 0] = clampByte(c.r);
    buf[16 + i * 3 + 1] = clampByte(c.g);
    buf[16 + i * 3 + 2] = clampByte(c.b);
  }
  return buf;
}

export function decodeCalState(bytes) {
  if (!bytes || bytes.length < CAL_STATE_SIZE) {
    throw new Error(`Expected ${CAL_STATE_SIZE}-byte CalState blob, got ${bytes?.length ?? 0}`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hwRev = dv.getUint32(0, true);
  const count = clamp(bytes[4], 1, MAX_COLORS);
  const activeIdx = clamp(bytes[5], 0, count - 1);
  const colorMode = bytes[6] === 1 ? 'hsv' : 'rgb';
  const previewMode = clamp(bytes[7], 0, 2);
  const brightness = clamp(dv.getFloat32(8, true), 0.05, 1.0);
  const dimTest = clamp(dv.getFloat32(12, true), 0.05, 1.0);

  const rgb = [];
  for (let i = 0; i < MAX_COLORS; i++) {
    rgb.push({
      r: bytes[16 + i * 3 + 0],
      g: bytes[16 + i * 3 + 1],
      b: bytes[16 + i * 3 + 2],
    });
  }
  return { hwRev, count, activeIdx, colorMode, previewMode, brightness, dimTest, rgb };
}

/* ── WebSerial HostLink Client ─────────────────────────────────────────── */

export class HostLinkClient {
  constructor() {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.readLoopDone = null;
    this.seq = 1;
    this.helloInfo = null;
    this.connected = false;

    this._rxAcc = [];
    this._inFlight = null;
    this._queue = Promise.resolve();
    this._onDisconnect = null;
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  onDisconnect(cb) {
    this._onDisconnect = cb;
  }

  async connect() {
    if (!HostLinkClient.isSupported()) {
      throw new Error('WebSerial is not supported in this browser. Use Chrome or Edge.');
    }

    // Filter to STMicro / Daisy CDC VID/PID (0x0483:0x5740) while letting user pick
    const port = await navigator.serial.requestPort({
      filters: [{ usbVendorId: 0x0483, usbProductId: 0x5740 }],
    });
    await port.open({ baudRate: 115200 });

    this.port = port;
    this.writer = port.writable.getWriter();
    this.reader = port.readable.getReader();
    this._rxAcc = [];
    this.connected = true;

    this.readLoopDone = this._readLoop();

    try {
      const info = await this.hello();
      this.helloInfo = info;
      return info;
    } catch (err) {
      await this.disconnect();
      throw err;
    }
  }

  async disconnect() {
    const wasConnected = this.connected;
    this.connected = false;
    this.helloInfo = null;

    if (this._inFlight) {
      clearTimeout(this._inFlight.timer);
      this._inFlight.reject(new Error('Disconnected'));
      this._inFlight = null;
    }

    try {
      if (this.reader) {
        await this.reader.cancel();
        this.reader.releaseLock();
      }
    } catch { /* ignore */ }
    this.reader = null;

    try {
      if (this.writer) {
        this.writer.releaseLock();
      }
    } catch { /* ignore */ }
    this.writer = null;

    try {
      if (this.port) {
        await this.port.close();
      }
    } catch { /* ignore */ }
    this.port = null;

    if (wasConnected && this._onDisconnect) {
      this._onDisconnect();
    }
  }

  async _readLoop() {
    try {
      while (this.connected && this.reader) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (!value) continue;
        for (let i = 0; i < value.length; i++) {
          const byte = value[i];
          if (byte !== 0) {
            if (this._rxAcc.length < 4096) this._rxAcc.push(byte);
            continue;
          }
          if (this._rxAcc.length === 0) continue;
          const chunk = new Uint8Array(this._rxAcc);
          this._rxAcc = [];
          const dec = cobsDecode(chunk);
          const frame = parseDecodedFrame(dec);
          if (frame) this._handleFrame(frame);
        }
      }
    } catch {
      // Serial port unplugged or cancelled
    } finally {
      if (this.connected) {
        await this.disconnect();
      }
    }
  }

  _handleFrame(frame) {
    if (!this._inFlight) return;
    if (frame.seq !== this._inFlight.seq) return;
    const { expectType, resolve, reject, timer } = this._inFlight;
    this._inFlight = null;
    clearTimeout(timer);

    if (frame.type === ERR_TYPE) {
      const code = frame.body[0] ?? 10;
      reject(new Error(`HostLink frame error (${STATUS_NAMES[code] || code})`));
      return;
    }
    if (frame.type !== expectType) {
      reject(new Error(`Unexpected response type 0x${frame.type.toString(16)}`));
      return;
    }
    const status = frame.body[0];
    if (status !== 0) {
      reject(new Error(`Device error: ${STATUS_NAMES[status] || `code ${status}`}`));
      return;
    }
    resolve(frame.body);
  }

  _sendCommand(type, body = new Uint8Array(0), timeoutMs = 2000) {
    const run = async () => {
      if (!this.connected || !this.writer) {
        throw new Error('Not connected');
      }
      const seq = (this.seq = (this.seq + 1) & 0xFFFF) || 1;
      const wire = buildFrame(type, seq, body);

      const responsePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this._inFlight && this._inFlight.seq === seq) {
            this._inFlight = null;
            reject(new Error(`HostLink timeout (cmd 0x${type.toString(16)})`));
          }
        }, timeoutMs);
        this._inFlight = { seq, expectType: type | RESP_FLAG, resolve, reject, timer };
      });

      await this.writer.write(wire);
      return await responsePromise;
    };

    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  async hello() {
    const body = await this._sendCommand(CMD.HELLO, new Uint8Array(0), 2000);
    const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    let off = 1; // skip status
    const protoVer = body[off++];
    const board = body[off++];
    const slotCount = body[off++];
    const bootSlot = body[off++];
    const uid = Array.from(body.subarray(off, off + 12))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    off += 12;
    const schemaHash = dv.getUint32(off, true); off += 4;
    const blobCapacity = dv.getUint32(off, true); off += 4;
    const descriptorLen = dv.getUint32(off, true); off += 4;
    const descriptorCrc = dv.getUint32(off, true); off += 4;
    const maxBody = dv.getUint16(off, true); off += 2;
    const liveSize = dv.getUint16(off, true); off += 2;

    const readStr = () => {
      const len = body[off++] || 0;
      const s = new TextDecoder().decode(body.subarray(off, off + len));
      off += len;
      return s;
    };

    const moduleId = readStr();
    const moduleName = readStr();
    const fwVersion = readStr();
    const fwGit = readStr();
    const sdkVersion = readStr();

    return {
      protoVer,
      board: board === 2 ? 'v2' : (board === 1 ? 'v1' : 'unknown'),
      slotCount,
      bootSlot,
      uid,
      schemaHash,
      blobCapacity,
      descriptorLen,
      descriptorCrc,
      maxBody,
      liveSize,
      moduleId,
      moduleName,
      fwVersion,
      fwGit,
      sdkVersion,
    };
  }

  async getLive() {
    if (!this.helloInfo) throw new Error('Not initialized');
    const maxChunk = Math.max(64, (this.helloInfo.maxBody || 512) - 16);
    const chunks = [];
    let offset = 0;
    let total = null;

    while (total === null || offset < total) {
      const req = new Uint8Array(6);
      const dv = new DataView(req.buffer);
      dv.setUint32(0, offset, true);
      dv.setUint16(4, maxChunk, true);

      const resp = await this._sendCommand(CMD.GET_LIVE, req, 1500);
      const rdv = new DataView(resp.buffer, resp.byteOffset, resp.byteLength);
      // [0] status, [1] target, [2..5] offset, [6..7] n, [8..9] total, [10..13] schema, [14..] bytes
      const n = rdv.getUint16(6, true);
      total = rdv.getUint16(8, true);
      if (n === 0) break;
      chunks.push(resp.slice(14, 14 + n));
      offset += n;
    }

    const out = new Uint8Array(offset);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }

  async setLive(payloadBytes) {
    if (!this.helloInfo) throw new Error('Not initialized');
    const { schemaHash, maxBody } = this.helloInfo;

    // 1) BLOB_BEGIN (target = 0xFF live audition)
    const beginReq = new Uint8Array(9);
    const bdv = new DataView(beginReq.buffer);
    beginReq[0] = TARGET_LIVE;
    bdv.setUint32(1, payloadBytes.length, true);
    bdv.setUint32(5, schemaHash >>> 0, true);
    await this._sendCommand(CMD.BLOB_BEGIN, beginReq, 2000);

    // 2) BLOB_DATA chunks
    const maxData = Math.max(64, (maxBody || 512) - 4);
    for (let offset = 0; offset < payloadBytes.length; offset += maxData) {
      const slice = payloadBytes.subarray(offset, offset + maxData);
      const dataReq = new Uint8Array(4 + slice.length);
      new DataView(dataReq.buffer).setUint32(0, offset, true);
      dataReq.set(slice, 4);
      await this._sendCommand(CMD.BLOB_DATA, dataReq, 2000);
    }

    // 3) BLOB_COMMIT
    const commitReq = new Uint8Array(4);
    new DataView(commitReq.buffer).setUint32(0, crc32(payloadBytes), true);
    await this._sendCommand(CMD.BLOB_COMMIT, commitReq, 2000);
  }

  async rebootToBootloader() {
    const req = new Uint8Array([1]);
    await this._sendCommand(CMD.REBOOT, req, 1500);
    await this.disconnect();
  }
}
