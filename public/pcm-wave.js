export function monoWave(samples, rate) {
  const buffer = new ArrayBuffer(44 + 2 * samples.length);
  const view = new DataView(buffer);
  function label(offset, value) {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  }
  label(0,'RIFF'); view.setUint32(4,buffer.byteLength - 8,true);
  label(8,'WAVE'); label(12,'fmt '); view.setUint32(16,16,true);
  view.setUint16(20,1,true); view.setUint16(22,1,true);
  view.setUint32(24,rate,true); view.setUint32(28,rate * 2,true);
  view.setUint16(32,2,true); view.setUint16(34,16,true);
  label(36,'data'); view.setUint32(40,samples.length * 2,true);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1,Math.min(1,samples[i]));
    view.setInt16(44 + i * 2,Math.round(value * (value < 0 ? 32768 : 32767)),true);
  }
  return new Blob([buffer],{type:'audio/wav'});
}
