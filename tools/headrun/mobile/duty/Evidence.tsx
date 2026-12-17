import { Text, View } from 'react-native';
import { campusTheme, EditorialPhoto } from '../../../../packages/mobile-design-system/src/index';

// Only allow the packaged evaluation scenes. A reference from a service
// neither grants access to a file nor supplies an external URL.
export function previewPhoto(reference: string) {
  const scene = reference === 'pilot-repair-photo' ? 'service'
    : reference === 'pilot-request-photo' ? 'meeting'
      : reference === 'pilot-item-photo' ? 'parcel' : undefined;
  if (!scene) return null;
  const { colors, type, spacing, radii } = campusTheme;
  const caption = scene === 'service' ? 'Repair evidence' : scene === 'meeting' ? 'Reported location' : 'Item evidence';
  return <View style={{ gap: spacing.sm }}>
    <Text style={{ ...type.detail, color: colors.muted }}>{caption} · Simulated photo</Text>
    <EditorialPhoto scene={scene} accessibilityLabel={caption + ' sample'}
      style={{ aspectRatio: 2, width: '100%', maxWidth: 360, borderRadius: radii.small }} />
  </View>;
}
