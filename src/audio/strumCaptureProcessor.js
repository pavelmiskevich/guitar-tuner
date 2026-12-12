/* global AudioWorkletProcessor, registerProcessor */

/** Прореживаем усреднением, сохраняя неполную группу между блоками Web Audio. */
class StrumCaptureProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.factor = processorOptions.factor;
    this.chunk = new Float32Array(1024);
    this.writeAt = 0;
    this.sum = 0;
    this.samplesInGroup = 0;
  }

  process(inputs) {
    const mono = inputs[0][0];
    if (!mono) return true;

    for (const sample of mono) {
      this.sum += sample;
      this.samplesInGroup++;
      if (this.samplesInGroup < this.factor) continue;

      this.chunk[this.writeAt++] = this.sum / this.factor;
      this.samplesInGroup = 0;
      this.sum = 0;

      // Передаём блок примерно раз в 20 мс, не рассылаем сообщения на каждый квант.
      if (this.writeAt === this.chunk.length) {
        this.port.postMessage(this.chunk, [this.chunk.buffer]);
        this.chunk = new Float32Array(1024);
        this.writeAt = 0;
      }
    }
    return true;
  }
}

registerProcessor('strum-capture', StrumCaptureProcessor);
