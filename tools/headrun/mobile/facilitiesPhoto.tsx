import { useEffect, useRef, useState } from 'react';
import { Image, View } from 'react-native';
import { campusTheme } from '@rmz/mobile-design-system';
import type { ProofAdapter, ProofTarget } from '../../../apps/mobile/facilities/src/device';
import { Action, Status, styles } from '../../../apps/mobile/facilities/src/ui';
import { chooseRepairPhoto, isRepairPhoto, readRepairPhoto } from '../media/client';
import { pngPrefix } from '../media/contracts';

function Photo({ uri, label }: { uri: string; label: string }) {
  const [failed, fail] = useState(false);
  if (failed || !uri.startsWith(pngPrefix)) return <Status alert>Photo unavailable.</Status>;
  return <View style={styles.stack}>
    <Status>{label} · Private</Status>
    <Image accessibilityLabel={label} resizeMode="contain" source={{ uri }} onError={() => fail(true)}
      style={{ width: '100%', maxWidth: 480, aspectRatio: 1.5, borderRadius: campusTheme.radii.small }} />
  </View>;
}

/** Load only on request. Local image bytes never enter the query cache or the operation journal. */
function SavedPhoto({ target, reference, purpose }: {
  target: ProofTarget; reference: string; purpose: 'request' | 'repair';
}) {
  const [uri, setUri] = useState<string>();
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const label = purpose === 'request' ? 'Reported location' : 'Repair evidence';
  const name = purpose === 'request' ? 'report photo' : 'work photo';
  async function show() {
    if (pending.current || target.signal.aborted) return;
    const local = new AbortController();
    pending.current = local;
    const stop = () => local.abort();
    target.signal.addEventListener('abort', stop, { once: true });
    setState('loading');
    try {
      const value = await readRepairPhoto(target.authority, target.requestId, reference, local.signal);
      if (!local.signal.aborted) {
        setUri(value);
        setState('idle');
      }
    } catch {
      if (!local.signal.aborted) setState('error');
    } finally {
      target.signal.removeEventListener('abort', stop);
      pending.current = null;
    }
  }
  return <View style={styles.stack}>
    <Action label={(uri ? 'Hide ' : 'View ') + name} disabled={state === 'loading'}
      onPress={() => uri ? setUri(undefined) : void show()} />
    {state === 'loading' && <Status>Checking photo access…</Status>}
    {state === 'error' && <Status alert>Unable to load this photo. Check your assignment and connection.</Status>}
    {uri && <Photo uri={uri} label={label} />}
  </View>;
}

export const privatePhotos: Pick<ProofAdapter, 'previewPhoto' | 'uploadWorkPhoto'> = {
  previewPhoto(reference, target, purpose) {
    if (!isRepairPhoto(reference)) return null;
    return <SavedPhoto key={JSON.stringify([target.requestId, target.expectedVersion, purpose, reference])}
      reference={reference} target={target} purpose={purpose} />;
  },
  async uploadWorkPhoto({ authority, requestId, expectedVersion, signal }) {
    const photo = await chooseRepairPhoto(authority, { requestId, expectedVersion }, signal);
    if (signal.aborted || !photo) return null;
    if (!isRepairPhoto(photo.reference) || !photo.uri.startsWith(pngPrefix)) {
      throw new Error('Invalid work photo');
    }
    return { requestId, expectedVersion, proofRef: 'pilot-repair-' + requestId, repairPhotoRef: photo.reference,
      preview: <Photo uri={photo.uri} label="Repair evidence" /> };
  },
};
