import { campusTheme, EditorialPhoto } from '@rmz/mobile-design-system';
import { ImagePlus } from 'lucide-react-native';
import { useLayoutEffect, useRef, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import { isRepairPhoto, pngPrefix } from '../../../media/contracts';
import { useCustomerScope } from '../Scope';
import { Note, Stack } from '../ui';
import { Link, useService } from './controls';

const samples = {
  'pilot-request-photo': { scene: 'meeting', description: 'Meeting room' },
  'pilot-item-photo': { scene: 'parcel', description: 'Parcel at reception' },
  'pilot-repair-photo': { scene: 'service', description: 'Facilities service' },
} as const;

function SamplePhoto({ photo }: { photo: keyof typeof samples }) {
  const sample = samples[photo];
  return (
    <Stack>
      <EditorialPhoto scene={sample.scene} style={styles.photo} accessibilityLabel={sample.description + ' · Simulated photo'} />
      <Note>{sample.description} · Simulated photo</Note>
    </Stack>
  );
}

export type Attachment = { kind: 'sample' } | { kind: 'uploaded'; requestRef: string; reference: string };
type AttachProps = { repair: boolean; attached?: Attachment; change: (next?: Attachment) => void };

export function AttachPhoto(props: AttachProps) {
  const { active } = useService();
  // Unmount the image and cancel an open picker when a pass or SOS covers
  // this panel. Only the opaque submission references belong to the form.
  return active ? <PhotoControls {...props} /> : null;
}

function PhotoControls({ repair, attached, change }: AttachProps) {
  const { chooseRepairPhoto, newId } = useCustomerScope();
  const { employee, run, busy } = useService();
  const [preview, setPreview] = useState<string>();
  const [failed, fail] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  function upload() {
    if (!repair || !chooseRepairPhoto || pending.current || busy || employee.signal.aborted) return;
    const controller = new AbortController();
    pending.current = controller;
    const signal = AbortSignal.any([employee.signal, controller.signal]);
    fail(false);
    // Open the picker in the original press gesture. The service wrapper
    // then keeps submission disabled until this selection has settled.
    const selection = (async () => {
      try {
        if (signal.aborted) return null;
        const requestRef = newId();
        const file = await chooseRepairPhoto({ requestRef }, signal);
        if (!file) return null;
        if (!file.uri.startsWith(pngPrefix) || !isRepairPhoto(file.reference)) return;
        return { ...file, requestRef };
      } catch { return; }
    })();
    run(() => selection, file => {
      pending.current = null;
      if (signal.aborted || file === null) return;
      if (!file) return fail(true);
      setPreview(file.uri);
      change({ kind: 'uploaded', requestRef: file.requestRef, reference: file.reference });
    });
  }

  if (attached) return (
    <Stack>
      {attached.kind === 'sample' ? <SamplePhoto photo={repair ? 'pilot-request-photo' : 'pilot-item-photo'} /> : (
        <View accessibilityLiveRegion="polite">
          {preview && <Photo uri={preview} label="Selected repair photo" />}
          <Note>Photo uploaded for this report.</Note>
        </View>
      )}
      <Link label="Remove photo" onPress={() => { setPreview(undefined); change(); }} />
    </Stack>
  );
  return (
    <Stack>
      {repair && chooseRepairPhoto ? <>
        <Note>Optional. Choose a test PNG or JPEG up to 8 MiB. Leave out people and personal details. Photos expire after 24 hours.</Note>
        <Link label="Choose repair photo" icon={ImagePlus} onPress={upload} />
        {failed && <View accessibilityLiveRegion="polite">
          <Note>Couldn’t upload the photo. Choose another file or submit without a photo.</Note>
        </View>}
      </> : <Note>{repair
        ? 'Upload a photo in the web app, or submit here without one. The sample below is for practice.'
        : 'The pilot uses a built-in sample photo. Keep your camera and personal files private.'}</Note>}
      <Link label="Attach sample photo" icon={ImagePlus} onPress={() => { fail(false); change({ kind: 'sample' }); }} />
    </Stack>
  );
}

function Photo({ uri, label }: { uri: string; label: string }) {
  return <Image accessible accessibilityRole="image" accessibilityLabel={label}
    source={{ uri }} resizeMode="contain" style={styles.photo} />;
}

type EvidenceProps = { reference?: string; purpose: 'request' | 'repair' | 'item'; requestId?: string };
export function Evidence({ reference, purpose, requestId }: EvidenceProps) {
  const { active } = useService();
  if (!active || !reference) return null;
  return <PhotoReview key={JSON.stringify([requestId, reference])} purpose={purpose} requestId={requestId} reference={reference} />;
}

function PhotoReview({ reference, purpose, requestId }: EvidenceProps & { reference: string }) {
  const { readRepairPhoto } = useCustomerScope();
  const [visible, show] = useState(false);
  const sample = `pilot-${purpose}-photo` as const;
  const label = purpose === 'repair' ? 'work photo' : 'report photo';
  if (reference !== sample && (!requestId || purpose === 'item' || !readRepairPhoto || !isRepairPhoto(reference))) {
    return <Note>{requestId && !readRepairPhoto
      ? 'Open the repair in the web app to check this photo.' : 'Photo unavailable in this pilot.'}</Note>;
  }
  return (
    <Stack>
      <Link label={(visible ? 'Hide ' : 'View ') + label} onPress={() => show(!visible)} />
      {visible && (reference === sample ? <SamplePhoto photo={sample} /> : requestId && readRepairPhoto && (
        <RepairPhoto requestId={requestId} reference={reference} label={purpose === 'repair' ? 'Work photo' : 'Report photo'} />
      ))}
    </Stack>
  );
}

function RepairPhoto({ requestId, reference, label }: { requestId: string; reference: string; label: string }) {
  const { employee } = useService();
  const { readRepairPhoto } = useCustomerScope();
  const [uri, set] = useState<string>();
  useLayoutEffect(() => {
    if (!readRepairPhoto || employee.signal.aborted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([employee.signal, controller.signal]);
    // Never place a service-supplied reference or arbitrary URL in an Image.
    void readRepairPhoto(requestId, reference, signal).then(result => {
      if (!signal.aborted) set(result.startsWith(pngPrefix) ? result : '');
    }).catch(() => { if (!signal.aborted) set(''); });
    return () => controller.abort();
  }, [employee, readRepairPhoto, requestId, reference]);
  return uri ? <Photo uri={uri} label={label} /> : (
    <View accessibilityLiveRegion="polite">
      <Note>{uri === undefined ? 'Checking photo access…' : 'Photo unavailable. It may have expired.'}</Note>
    </View>
  );
}

const styles = StyleSheet.create({
  photo: { width: '100%', aspectRatio: 2, borderRadius: campusTheme.radii.card },
});
