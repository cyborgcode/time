// The Kairos timer engine (Rust, compiled to WebAssembly) running on this
// device: offline, the timer behaves exactly as it does on the server.
// The same loader logic is used by the GNOME extension.

export class Engine {
  constructor(exports) {
    this.x = exports;
    this.encoder = new TextEncoder();
    this.decoder = new TextDecoder();
    const seed = new Uint32Array(2);
    crypto.getRandomValues(seed);
    this.seed = (BigInt(seed[0]) << 32n | BigInt(seed[1])).toString();
  }

  static async load(url = '/kairos.wasm') {
    const res = await fetch(url);
    const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
    return new Engine(instance.exports);
  }

  call(request) {
    if (this.seed) {
      request = { ...request, seed: Number(BigInt(this.seed) % 9007199254740991n) };
      this.seed = null;
    }
    const input = this.encoder.encode(JSON.stringify(request));
    const ptr = this.x.alloc(input.length);
    new Uint8Array(this.x.memory.buffer, ptr, input.length).set(input);
    const packed = BigInt.asUintN(64, BigInt(this.x.run(ptr, input.length)));
    const outPtr = Number(packed >> 32n);
    const outLen = Number(packed & 0xffffffffn);
    const text = this.decoder.decode(new Uint8Array(this.x.memory.buffer, outPtr, outLen).slice());
    this.x.dealloc(outPtr, outLen);
    const reply = JSON.parse(text);
    if (reply.error) throw new Error(reply.error);
    return reply; // { state, events, deadline }
  }

  tick(state, settings, now) {
    return this.call({ op: 'tick', state, settings, now });
  }

  apply(state, settings, command, now) {
    const { at, ...cmd } = command;
    return this.call({ op: 'apply', state, settings, command: cmd, now });
  }

  applySettings(state, settings, now) {
    return this.call({ op: 'settings', state, settings, now });
  }

  fresh(settings, now) {
    return this.call({ op: 'new', settings, now });
  }
}
