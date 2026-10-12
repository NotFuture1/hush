// Helpers the e2e test calls inside the page (or frame).
window.tryDrm = async (keySystem, robustness = '') => {
  const cfg = [{
    initDataTypes: ['keyids', 'cenc'],
    videoCapabilities: [{ contentType: 'video/webm; codecs="vp8"', robustness }],
  }];
  try {
    const access = await navigator.requestMediaKeySystemAccess(keySystem, cfg);
    return 'ok:' + access.keySystem;
  } catch (e) {
    return e.name;
  }
};
window.drmPolicy = () => {
  const fp = document.permissionsPolicy || document.featurePolicy;
  return fp ? fp.allowsFeature('encrypted-media') : 'n/a';
};
