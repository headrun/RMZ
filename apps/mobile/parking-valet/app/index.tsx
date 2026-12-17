import { LockKeyhole } from 'lucide-react-native';
import { useContext, useState } from 'react';
import { Text, View, useWindowDimensions } from 'react-native';
import { CampusBrand, SpecularButton } from '@rmz/mobile-design-system';
import { RecoveryPanel, useDesk } from '../src/actions';
import { Charging } from '../src/charging';
import { Equipment, Shift, type LaneEquipment, type ActiveShift } from '../src/device';
import { Availability, Lane } from '../src/lane';
import { colors, Notice, Page, stroke, ui } from '../src/surface';
import { ValetQueue } from '../src/valet';

function Workspace({ shift, equipment }: { shift: ActiveShift; equipment: LaneEquipment }) {
  const desk = useDesk(shift, equipment);
  const { width, fontScale } = useWindowDimensions();
  const split = width >= 820 && fontScale <= 1.4;
  const valet = desk.authority.role === 'valet';
  const [charging, toggle] = useState(false);
  const queue = valet && desk.can('listValetRequests');
  const ev = !valet && (desk.can('getEvReservation') || desk.can('listEvSlots'));
  return (
    <Page>
      <View style={[ui.row, ui.bar]}>
        <CampusBrand label="Parking & valet" />
        <SpecularButton label="Lock & hand over" tone="secondary" compact
          icon={<LockKeyhole color={colors.ink} size={20} strokeWidth={stroke.icon} />}
          onPress={() => void shift.lock('handover')} />
      </View>
      <View>
        <Text accessibilityRole="header" style={ui.title}>{valet ? 'Valet desk' : 'Parking lane'}</Text>
        <Text style={ui.note}>{shift.scope.campus} · {shift.scope.tenant} · {shift.scope.resource}</Text>
      </View>
      {(desk.message || desk.busy) && (
        <View style={ui.strip}><Notice>{desk.busy ? 'Checking with the facility…' : desk.message}</Notice></View>
      )}
      {!desk.checks || desk.checks.length ? (
        <>
          <RecoveryPanel desk={desk} />
          {queue && desk.checks?.every(check => check.state === 'acceptanceRequired') &&
            <ValetQueue desk={desk} acceptanceOnly />}
        </>
      ) : (
        <View style={split ? ui.split : ui.stack}>
          <View style={split ? ui.column : ui.stack}>
            {charging ? <Charging desk={desk} /> : <Lane desk={desk} />}
            {ev && <SpecularButton label={charging ? 'Back to lane' : 'Check EV charging'} tone="secondary"
              disabled={desk.busy} onPress={() => { toggle(!charging); desk.report(''); }} />}
          </View>
          {desk.can('getParkingAvailability') && (
            <View style={split ? ui.column : ui.stack}><Availability /></View>
          )}
        </View>
      )}
      {equipment.emergencyContact && <Notice>Emergency contact · {equipment.emergencyContact}</Notice>}
    </Page>
  );
}

export default function Index() {
  const shift = useContext(Shift);
  const equipment = useContext(Equipment);
  if (!shift?.isCurrent() || !equipment) return null;
  return <Workspace shift={shift} equipment={equipment} />;
}
