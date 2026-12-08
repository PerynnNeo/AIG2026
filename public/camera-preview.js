// The caller owns the stream and stops its tracks on failure, cancellation or teardown.
export function startCameraPreview(video, stream, {signal, timeoutMs = 15000} = {}) {
  const aborted = () => new DOMException("Camera startup cancelled.", "AbortError");
  const lost = () => Error("The camera disconnected before sending a picture. Reconnect it or select a different camera.");
  if (signal?.aborted) return Promise.reject(aborted());
  const track = stream?.getVideoTracks?.()[0];
  if (!track || track.readyState === "ended") return Promise.reject(lost());
  return new Promise((resolve,reject) => {
    let settled=false, playing=false, frameId=null, timer, poll;
    const events=["loadeddata","canplay","playing","timeupdate","resize"];
    function finish(error) {
      if (settled) return;
      settled=true;
      clearTimeout(timer); clearInterval(poll);
      if (frameId!==null) video.cancelVideoFrameCallback?.(frameId);
      events.forEach(name=>video.removeEventListener(name,check));
      video.removeEventListener("error",failed); track.removeEventListener?.("ended",disconnected);
      signal?.removeEventListener("abort",cancel);
      if (error) reject(error); else resolve(video);
    }
    function check() {
      if (settled) return;
      if (video.srcObject!==stream || signal?.aborted) return finish(aborted());
      if (track.readyState==="ended") return finish(lost());
      if (playing && video.readyState>=2 && video.videoWidth>0 && video.videoHeight>0) finish();
    }
    function frame() { frameId=null; check(); }
    const cancel=()=>finish(aborted()), disconnected=()=>finish(lost());
    const failed=()=>finish(Error("The camera opened, but its video could not play. Stop other camera apps and retry, or select a different camera."));
    try {
      video.muted=true; video.playsInline=true; video.srcObject=stream;
      events.forEach(name=>video.addEventListener(name,check));
      video.addEventListener("error",failed); track.addEventListener?.("ended",disconnected);
      signal?.addEventListener("abort",cancel,{once:true});
      if (signal?.aborted) return cancel();
      timer=setTimeout(()=>finish(new DOMException("The camera opened but its preview did not start. Keep this tab visible, close apps using the camera and retry. Choose another camera if available.","TimeoutError")),timeoutMs);
      if (typeof video.requestVideoFrameCallback==="function") frameId=video.requestVideoFrameCallback(frame);
      // Detached cue videos and background windows do not always receive presentation callbacks.
      poll=setInterval(check,125);
      Promise.resolve(video.play()).then(()=>{ playing=true; check(); },error=>{
        if (signal?.aborted) return cancel();
        if(error?.name==="NotAllowedError") finish(Error("Video playback was blocked. Keep this tab visible and press Start camera again."));
        else failed();
      });
    } catch(error) { finish(error); }
  });
}
