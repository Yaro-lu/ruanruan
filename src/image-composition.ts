export const IMAGE_CAPTURE_MOMENTS = ['now', 'recreated'] as const;
export const IMAGE_CAMERA_MODES = ['auto', 'selfie', 'mirror_selfie', 'rear_camera', 'other_person', 'timer'] as const;
export type ImageCaptureMoment = typeof IMAGE_CAPTURE_MOMENTS[number];
export type ImageCameraMode = typeof IMAGE_CAMERA_MODES[number];
export interface ImageComposition {
  captureMoment?: ImageCaptureMoment;
  cameraMode?: ImageCameraMode;
}

// The scene author sees the conversation; the isolated image worker receives
// only the approved proposal. Carry camera intent across that boundary.
export function imageCompositionPrompt(composition: ImageComposition) {
  const moment = composition.captureMoment ?? 'now', camera = composition.cameraMode ?? 'auto';
  const modes: Record<ImageCameraMode, string> = {
    auto: moment === 'now'
      ? 'This is a photo the woman is taking now to send in her own chat. Choose a physically plausible self-capture viewpoint for the described scene. For a photo of herself, prefer a handheld front-camera selfie at arm\'s length, with casual close or upper-body framing, subtle phone wide-angle perspective and natural cropping. If the subject is the surroundings or an object rather than her face, use her rear-camera point of view. Use a mirror only when a suitable mirror is established in the scene. If both hands must be occupied, a phone resting on an existing stable surface with a timer is possible when the setting supports it. Do not invent a photographer or an unseen observer simply to preserve the references\' third-person framing.'
      : 'This recreates a past or imagined photo. Choose a camera position consistent with the described original shot; do not force a present-day selfie. Keep the photographer and camera placement physically plausible.',
    selfie: 'Use a handheld front-camera selfie at arm\'s length. The woman is holding the camera herself with one hand; use casual close or upper-body framing, mild phone wide-angle perspective, plausible arm position and natural edge cropping. The full phone is behind the lens, not floating visibly in front of it. Do not show both hands occupied by other tasks, a distant full-body observer view, or a mirror composition.',
    mirror_selfie: 'Use the requested mirror selfie: the woman holds her phone toward the mirror, and the camera sees her reflection. Keep the reflected phone, hands, left/right relationships and room geometry consistent. The mirror must be part of the described setting; do not substitute a camera looking directly at her from another person\'s position.',
    rear_camera: 'Use the woman\'s own rear-phone-camera point of view, showing the described surroundings or objects. She is the camera operator, not a subject being watched by an invisible photographer; only plausible hands or body edges may enter the frame. Her face does not need to appear.',
    other_person: 'Honor the explicitly chosen photo taken by another person and the camera position described in the scene. Do not force a selfie. Do not invent an additional relationship, companion or off-frame event beyond that specified photography setup.',
    timer: 'Use a self-timer photo with the woman\'s phone resting on a stable surface established in the scene. Keep lens height, distance, crop and perspective plausible for that surface. This allows both hands to be free; do not imply an unseen photographer or use an impossible floating camera.',
  };
  return `Camera setup (captureMoment=${moment}; cameraMode=${camera}): ${modes[camera]} The historical character photo is an identity reference, not a camera-angle or pose template. The scene reference establishes the place and object relationships, not a mandatory viewpoint: reproject, crop and occlude it naturally from the selected camera position. Preserve her identity and the setting while following this camera setup.`;
}
