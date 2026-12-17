import type { Input, Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { campusTheme, SpecularButton, SpringPressable } from '@rmz/mobile-design-system';
import { Star } from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Field, Heading, Note, Stack } from '../ui';
import { Reference, Status } from './presentation';
import { useAction } from './shared';

type Props = Pick<Input<'submitRating'>, 'evidenceId' | 'kind'> & { employee: Employee };
const prompts = { OUTLET: 'How was your meal?', EVENT: 'How was the event?', SERVICE: 'How was the service?' };
const { colors, spacing, target, radii } = campusTheme;

// Only render for a completed journey. The controller re-reads the evidence
// immediately before the journalled submission. Never carry a draft to another receipt.
export function Rating(props: Props) {
  return <Form key={props.kind + '/' + props.evidenceId} {...props} />;
}

function Form({ employee, kind, evidenceId }: Props) {
  const [score, rate] = useState(0);
  const [comment, write] = useState('');
  const [receipt, setReceipt] = useState<Output<'submitRating'>>();
  const action = useAction(employee);
  if (receipt) return (
    <Stack>
      <Status positive>Rating recorded · {score} of 5</Status>
      <Reference id={receipt.id} />
    </Stack>
  );
  if (action.denied) return action.notice;
  const submit = () => {
    if (!score || action.blocked) return;
    const note = comment.trim();
    action.run(() => employee.community.feedback.submit({
      kind, evidenceId, score, ...(note && { comment: note }),
    }), setReceipt);
  };
  return (
    <Stack>
      <View style={local.prompt}>
        <Heading>{prompts[kind]}</Heading>
        <View accessibilityRole="radiogroup" accessibilityLabel="Rating" style={local.stars}>
          {[1, 2, 3, 4, 5].map(value => (
            <SpringPressable key={value} accessibilityRole="radio" accessibilityState={{ checked: score === value }}
              accessibilityLabel={value === 1 ? '1 star' : value + ' stars'} disabled={action.blocked}
              onPress={() => rate(value)} radius={radii.button} style={local.star}>
              <Star aria-hidden size={30} color={colors.ink} fill={value <= score ? colors.ink : 'none'}
                strokeWidth={campusTheme.stroke.icon} />
            </SpringPressable>
          ))}
        </View>
      </View>
      <Field label="Add a comment (optional)" value={comment} maxLength={500} onChangeText={write}
        editable={!action.blocked} multiline />
      <Note>Use sample feedback only. Leave out personal details.</Note>
      {action.notice}
      <SpecularButton label="Send rating" disabled={!score || action.blocked} onPress={submit} />
    </Stack>
  );
}

const local = StyleSheet.create({
  prompt: { gap: spacing.sm },
  stars: { flexDirection: 'row', flexWrap: 'wrap' },
  star: { minHeight: target.minimum, minWidth: target.minimum, alignItems: 'center', justifyContent: 'center' },
});
