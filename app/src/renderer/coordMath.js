/**
 * Renderer helper for accurate letterboxed/pillarboxed video coordinate normalization.
 * Mirrors computeVideoNormalizedCoords in src/main/keyMap.js.
 */
(function initCoordMath(global) {
  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function computeVideoNormalizedCoords(clientX, clientY, videoRect, videoWidth, videoHeight) {
    if (!videoRect || videoRect.width <= 0 || videoRect.height <= 0) return null;
    if (!videoWidth || !videoHeight || videoWidth <= 0 || videoHeight <= 0) return null;

    const containerAspect = videoRect.width / videoRect.height;
    const videoAspect = videoWidth / videoHeight;

    let renderWidth = videoRect.width;
    let renderHeight = videoRect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (videoAspect > containerAspect) {
      renderHeight = videoRect.width / videoAspect;
      offsetY = (videoRect.height - renderHeight) / 2;
    } else {
      renderWidth = videoRect.height * videoAspect;
      offsetX = (videoRect.width - renderWidth) / 2;
    }

    const localX = clientX - videoRect.left - offsetX;
    const localY = clientY - videoRect.top - offsetY;

    if (localX < 0 || localX > renderWidth || localY < 0 || localY > renderHeight) {
      return null;
    }

    return {
      x: clamp(localX / renderWidth, 0, 1),
      y: clamp(localY / renderHeight, 0, 1),
    };
  }

  global.RemoteDeskMath = { computeVideoNormalizedCoords };
})(window);
