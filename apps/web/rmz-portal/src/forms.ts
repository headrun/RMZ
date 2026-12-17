import type { FormEvent } from 'react';

export function formValues(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  return { value: (key: string) => String(fields.get(key) ?? '').trim(), reset: () => form.reset() };
}

