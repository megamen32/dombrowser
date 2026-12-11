import {readConfig, makeFixture, reportToParent, showBootFailure} from './fixture-common.js';

function start() {
  const config = readConfig();
  const video = document.getElementById('nested-video');
  const buttons = ['video-play', 'video-pause', 'video-seek', 'video-restart'].map(id => document.getElementById(id));
  let metadataLoaded = false, presentedFrames = null, frameCallbacks = 0, lastFrameUpdate = 0;
  let requestState = 'idle', seekTarget = null, playbackError = null;
  const finite = value => Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
  function mediaState() {
    const quality = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null;
    const decodedFrames = quality && Number.isFinite(quality.totalVideoFrames) ? quality.totalVideoFrames :
      Number.isFinite(video.webkitDecodedFrameCount) ? video.webkitDecodedFrameCount : null;
    return {paused: video.paused, currentTime: finite(video.currentTime), duration: finite(video.duration),
      readyState: video.readyState, networkState: video.networkState, ended: video.ended, muted: video.muted,
      videoWidth: video.videoWidth, videoHeight: video.videoHeight, metadataLoaded, seeking: video.seeking,
      decodedFrames, presentedFrames, frameCallbacks, requestState, seekTarget, error: playbackError,
      currentSrc: video.currentSrc};
  }
  const fixture = makeFixture('frame-two', config, {video: mediaState()});
  function updateMedia() {
    const state = mediaState();
    fixture.update({video: state});
    document.getElementById('video-state').textContent = `${state.paused ? 'paused' : 'playing'}; time=${state.currentTime ?? '?'} / ${state.duration ?? '?'} s; decoded=${state.decodedFrames ?? 'unavailable'}; presented=${state.presentedFrames ?? 'unavailable'}; request=${requestState}${playbackError ? `; error=${playbackError}` : ''}`;
  }
  function metadataReady() {
    if (!Number.isFinite(video.duration) || video.duration <= 0 || !video.videoWidth || !video.videoHeight) return;
    metadataLoaded = true;
    for (const button of buttons) button.disabled = false;
    updateMedia();
    if (!fixture.snapshot().ready) fixture.ready();
  }
  reportToParent(config, fixture);
  video.addEventListener('loadedmetadata', metadataReady);
  video.addEventListener('loadeddata', metadataReady);
  for (const name of ['play', 'pause', 'timeupdate', 'seeking', 'seeked', 'ended', 'durationchange']) {
    video.addEventListener(name, () => {if (name === 'seeked') requestState = 'seek-complete'; updateMedia();});
  }
  video.addEventListener('error', () => {
    playbackError = `Local video failed (media error ${video.error?.code || 'unknown'}).`;
    updateMedia(); fixture.fail(playbackError);
  });
  document.getElementById('video-play').addEventListener('click', event => {
    playbackError = null; requestState = 'play-pending'; updateMedia();
    fixture.action('video-play', event, {time: finite(video.currentTime)});
    video.play().then(() => {requestState = 'play-confirmed'; updateMedia();}, error => {
      requestState = 'play-rejected'; playbackError = String(error.message || error); updateMedia(); fixture.fail(playbackError);
    });
  });
  document.getElementById('video-pause').addEventListener('click', event => {
    video.pause(); requestState = 'pause-requested'; updateMedia();
    fixture.action('video-pause', event, {time: finite(video.currentTime), paused: video.paused});
  });
  function seek(event, target, action) {
    video.pause(); seekTarget = target; requestState = 'seek-pending'; video.currentTime = target;
    updateMedia(); fixture.action(action, event, {target, paused: video.paused});
  }
  document.getElementById('video-seek').addEventListener('click', event => seek(event, 2.5, 'video-seek'));
  document.getElementById('video-restart').addEventListener('click', event => seek(event, 0, 'video-restart'));
  if (typeof video.requestVideoFrameCallback === 'function') {
    const frame = (now, metadata) => {
      frameCallbacks++;
      presentedFrames = Number.isFinite(metadata.presentedFrames) ? metadata.presentedFrames : null;
      if (now - lastFrameUpdate >= 150 || video.paused) {lastFrameUpdate = now; updateMedia();}
      video.requestVideoFrameCallback(frame);
    };
    video.requestVideoFrameCallback(frame);
  }
  metadataReady();
  updateMedia();
}

try {start();} catch (error) {showBootFailure(error);}
