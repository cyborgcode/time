// All sounds are synthesized with the Web Audio API: no audio files to
// download, nothing to license, works offline.

export const ALERTS = {
  bell: 'Bell',
  chime: 'Chime',
  gong: 'Soft gong',
  digital: 'Digital beeps',
  none: 'Silent',
};

export const AMBIENT = {
  none: 'Off',
  brown: 'Brown noise',
  pink: 'Pink noise',
  white: 'White noise',
  rain: 'Rain',
  clock: 'Ticking clock',
};

export class Sound {
  constructor() {
    this.ctx = null;
    this.ambient = null;
    this.ambientKind = 'none';
    this.ambientVolume = 0.4;
    this.buffers = {};
    this.loopEnds = {};
  }

  /** Must be called from a user gesture at least once (mobile autoplay rules). */
  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
  }

  get ready() {
    return !!this.ctx && this.ctx.state === 'running';
  }

  // --- alerts -------------------------------------------------------------

  play(kind, volume = 0.8, { loud = false } = {}) {
    this.unlock();
    if (!this.ctx || kind === 'none') return;
    const t = this.ctx.currentTime + 0.02;
    const out = this.ctx.createGain();
    out.gain.value = volume;
    out.connect(this.master);
    switch (kind) {
      case 'chime':
        [659.25, 783.99, 1046.5].forEach((f, i) => this.bell(out, f, t + i * 0.18, 1.6, 0.5));
        if (loud) [1046.5, 783.99, 1318.5].forEach((f, i) => this.bell(out, f, t + 0.8 + i * 0.18, 1.6, 0.5));
        break;
      case 'gong':
        this.bell(out, 196, t, 4.5, 0.9, [1, 2.0, 2.98, 4.1], [1, 0.5, 0.3, 0.15]);
        break;
      case 'digital':
        for (let i = 0; i < (loud ? 3 : 2); i++) {
          for (let j = 0; j < 4; j++) this.beep(out, 2093, t + i * 0.9 + j * 0.12, 0.07);
        }
        break;
      default:
        this.bell(out, 880, t, 2.8, 0.8);
        if (loud) {
          this.bell(out, 880, t + 0.7, 2.8, 0.8);
          this.bell(out, 1174.66, t + 1.4, 3.2, 0.8);
        }
    }
  }

  // Inharmonic partials give a bell-like timbre.
  bell(out, freq, t, decay, gain, ratios = [1, 2.76, 5.4, 8.93], amps = [1, 0.45, 0.22, 0.1]) {
    ratios.forEach((r, i) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq * r;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(gain * amps[i], t + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, t + decay / (1 + i * 0.6));
      osc.connect(g).connect(out);
      osc.start(t);
      osc.stop(t + decay + 0.1);
    });
  }

  beep(out, freq, t, len) {
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    g.gain.setValueAtTime(0.12, t);
    g.gain.setValueAtTime(0, t + len);
    osc.connect(g).connect(out);
    osc.start(t);
    osc.stop(t + len + 0.01);
  }

  // --- ambient ------------------------------------------------------------

  setAmbient(kind, volume = this.ambientVolume) {
    this.ambientVolume = volume;
    if (kind === this.ambientKind && this.ambient) {
      this.ambient.gain.gain.setTargetAtTime(volume, this.ctx.currentTime, 0.2);
      return;
    }
    this.stopAmbient();
    this.ambientKind = kind;
    if (kind === 'none') return;
    this.unlock();
    if (!this.ctx) return;
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    gain.connect(this.master);
    let src;
    if (kind === 'clock') {
      src = this.ctx.createBufferSource();
      src.buffer = this.clockBuffer();
      src.loop = true;
      src.connect(gain);
    } else {
      const noise = kind === 'rain' ? 'pink' : kind;
      src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer(noise);
      src.loop = true;
      src.loopEnd = this.loopEnds[noise];
      if (kind === 'rain') {
        const hp = this.ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = 400;
        const lp = this.ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 6000;
        src.connect(hp).connect(lp).connect(gain);
      } else {
        src.connect(gain);
      }
    }
    src.start();
    gain.gain.setTargetAtTime(volume, this.ctx.currentTime, 0.6);
    this.ambient = { src, gain };
  }

  stopAmbient() {
    if (!this.ambient) return;
    const { src, gain } = this.ambient;
    this.ambient = null;
    this.ambientKind = 'none';
    try {
      gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.3);
      src.stop(this.ctx.currentTime + 1.5);
    } catch {}
  }

  noiseBuffer(kind) {
    if (this.buffers[kind]) return this.buffers[kind];
    const seconds = 8;
    const rate = this.ctx.sampleRate;
    const buf = this.ctx.createBuffer(2, rate * seconds, rate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
      for (let i = 0; i < d.length; i++) {
        const white = Math.random() * 2 - 1;
        if (kind === 'white') {
          d[i] = white * 0.25;
        } else if (kind === 'pink') {
          // Paul Kellet's refined filter.
          b0 = 0.99886 * b0 + white * 0.0555179;
          b1 = 0.99332 * b1 + white * 0.0750759;
          b2 = 0.969 * b2 + white * 0.153852;
          b3 = 0.8665 * b3 + white * 0.3104856;
          b4 = 0.55 * b4 + white * 0.5329522;
          b5 = -0.7616 * b5 - white * 0.016898;
          d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.08;
          b6 = white * 0.115926;
        } else {
          last = (last + 0.02 * white) / 1.02;
          d[i] = last * 2.8;
        }
      }
      // Cross-fade the loop point so it doesn't click.
      const fade = Math.floor(rate * 0.5);
      for (let i = 0; i < fade; i++) {
        const k = i / fade;
        d[i] = d[i] * k + d[d.length - fade + i] * (1 - k);
      }
    }
    // Loop over [0, length - fade): the blended head continues the tail seamlessly.
    this.loopEnds[kind] = (buf.length - Math.floor(rate * 0.5)) / rate;
    this.buffers[kind] = buf;
    return buf;
  }

  clockBuffer() {
    if (this.buffers.clock) return this.buffers.clock;
    const rate = this.ctx.sampleRate;
    const buf = this.ctx.createBuffer(1, rate * 2, rate);
    const d = buf.getChannelData(0);
    for (const [start, pitch] of [[0, 1], [1, 0.8]]) {
      const s0 = Math.floor(start * rate);
      for (let i = 0; i < rate * 0.03; i++) {
        const env = Math.exp(-i / (rate * 0.004));
        d[s0 + i] = (Math.random() * 2 - 1) * env * 0.5 * pitch + Math.sin((i / rate) * 2 * Math.PI * 2500 * pitch) * env * 0.3;
      }
    }
    this.buffers.clock = buf;
    return buf;
  }
}
