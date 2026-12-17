import { withStack } from './stack.ts';

void withStack(42000, true, async ({ health }) => console.log(JSON.stringify(health)));
