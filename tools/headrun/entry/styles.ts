import { webTheme } from '../../../packages/web-ui/src/theme.ts';

// The host serves this as an external stylesheet before any portal app is loaded.
const variables = Object.entries(webTheme).filter(([name]) => name.startsWith('--rmz-'))
  .map(([name, value]) => `${name}:${value};`).join('\n');

export const entryCss = `
:root {
  ${variables}
  color-scheme: ${webTheme.colorScheme};
  font: 100%/1.45 ui-sans-serif, system-ui, sans-serif;
  color: var(--rmz-text);
  background: var(--rmz-canvas);
}
* { box-sizing: border-box; min-inline-size: 0; }
[hidden] { display: none !important; }
body, h1, p, fieldset, input { margin: 0; }
body { overflow-wrap: anywhere; container: page / inline-size; }
fieldset { border: 0; padding: 0; }
svg { flex: none; width: 1.375rem; height: 1.375rem; }
h1 {
  font-size: clamp(2.15rem, 1.5rem + 1.7vw, 3rem);
  font-weight: var(--rmz-heading-weight);
  letter-spacing: -.04em;
  line-height: 1.08;
  text-wrap: balance;
  margin-bottom: var(--rmz-space-md);
}
p { color: var(--rmz-secondary-text); text-wrap: pretty; }
#intro, #employer-intro, #delivery, #protected > p { font-size: 1.125rem; letter-spacing: -.018em; }
.brand { font-size: 2rem; font-weight: 850; letter-spacing: -.025em; line-height: 1; }
.campus {
  background: var(--rmz-primary-action) url('/_entry/campus.jpg') 58% 55% / cover no-repeat;
  color: var(--rmz-action-text);
}
.entry {
  min-height: 100vh;
  min-height: 100svh;
  display: grid;
  grid-template-columns: 52% 1fr;
}
.entry header {
  --inset: max(3.75vw, env(safe-area-inset-bottom), env(safe-area-inset-left));
  display: flex;
  align-items: flex-end;
  font-size: clamp(3.25rem, 6vw, 6rem);
  padding: var(--inset);
  background-image: linear-gradient(to top, var(--rmz-photo-edge) calc(var(--inset) + .3em),
    var(--rmz-photo-clear) calc(var(--inset) + 2.75em)), url('/_entry/campus.jpg');
  background-position: center, 72% center;
}
.entry .brand { font-size: 1em; }
form {
  width: min(27rem, 80%);
  place-self: center;
  padding-block: max(var(--rmz-space-3xl), 6vh);
}
button, input { font: inherit; color: inherit; }
a, button {
  color: var(--rmz-text);
  cursor: pointer;
  font-weight: var(--rmz-label-weight);
  text-underline-offset: .2em;
  text-decoration-thickness: 1px;
}
button {
  min-height: var(--rmz-target);
  background: none;
  border: 1px solid transparent;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--rmz-space-sm);
  padding: var(--rmz-space-sm) 0;
}
a:hover { text-decoration-thickness: 2px; }
button:enabled:hover, .options button:enabled { text-decoration-line: underline; }
button:disabled { color: var(--rmz-secondary-text); cursor: default; }
:where(a, input, button, summary):focus-visible, .choice input:focus-visible + span {
  outline: .1875rem solid var(--rmz-focus);
  outline-offset: .1875rem;
}
.choice {
  display: flex;
  gap: var(--rmz-space-3xl);
  border-bottom: var(--rmz-rule) solid var(--rmz-border);
  margin-top: var(--rmz-space-2xl);
}
.choice label { position: relative; }
.choice input { opacity: 0; position: absolute; inset: 0; width: 100%; height: 100%; cursor: pointer; }
.choice span {
  display: grid;
  place-items: center;
  min-height: 2.875rem;
  height: 100%;
  color: var(--rmz-secondary-text);
  font-size: var(--rmz-body-size);
  font-weight: 550;
  border-bottom: .1875rem solid transparent;
  margin-bottom: -1px;
}
.choice input:checked + span { color: var(--rmz-text); border-color: currentColor; font-weight: var(--rmz-heading-weight); }
.choice input:hover + span { color: var(--rmz-text); }
.field { display: block; font-weight: var(--rmz-label-weight); margin: var(--rmz-space-2xl) 0 var(--rmz-space-sm); }
.field-heading {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  column-gap: var(--rmz-space-sm);
}
.field-heading:has(#company-toggle:not([hidden])) { margin-block: var(--rmz-space-md) var(--rmz-space-xs); }
.field-heading:has(#company-toggle:not([hidden])) .field { margin: 0; }
.address { position: relative; }
.address svg { position: absolute; inset-inline-start: var(--rmz-space-lg); top: 50%; transform: translateY(-50%); pointer-events: none; }
input:not([type="radio"]) {
  display: block;
  width: 100%;
  background: var(--rmz-canvas);
  border: 1px solid var(--rmz-field-border);
  border-radius: var(--rmz-radius-small);
  min-height: var(--rmz-control-height);
  padding: var(--rmz-space-md) var(--rmz-space-lg);
  font-size: var(--rmz-body-size);
}
#email { padding-inline-start: 3.25rem; }
input[inputmode="numeric"] { letter-spacing: .22em; font-variant-numeric: tabular-nums; }
input::placeholder { color: var(--rmz-secondary-text); letter-spacing: normal; opacity: 1; }
input[aria-invalid="true"] { outline: .125rem solid var(--rmz-critical); outline-offset: .125rem; }
/* One native OTP input keeps selection, paste, autofill and screen-reader editing
   intact. Above the minimum width, six empty borders mark the digit positions. */
.code { container-type: inline-size; }
.digits > div { display: none; }
@media (forced-colors: none) {
  @container (min-width: 18rem) {
    .digits:not(:has(.plain)) {
      --gap: var(--rmz-space-sm);
      --step: calc((100cqi + var(--gap)) / 6);
      position: relative;
      overflow: clip;
      border-radius: var(--rmz-radius-small);
    }
    .digits:not(:has(.plain)) > div {
      position: absolute;
      inset: 0;
      pointer-events: none;
      display: grid;
      grid-template-columns: repeat(6, 1fr);
      gap: var(--gap);
    }
    .digits span { border-radius: var(--rmz-radius-small); border: 1px solid var(--rmz-field-border); }
    .digits:not(:has(.plain)) #code {
      --indent: calc((var(--step) - var(--gap) - 1ch) / 2);
      width: calc(100% + var(--indent) + var(--gap) + 2px);
      height: 3.75rem;
      border: 0;
      padding: 0 0 0 var(--indent);
      letter-spacing: calc(var(--step) - 1ch);
      font-weight: 620;
      font-size: 1.5rem;
      outline: none;
    }
    .digits #code:not(.plain)::placeholder { color: transparent; }
    .digits:has(#code:not(.plain):focus) { outline: .1875rem solid var(--rmz-focus); outline-offset: .1875rem; }
    .digits:has(#code:not(.plain)[aria-invalid="true"]) { outline: .125rem solid var(--rmz-critical); outline-offset: .125rem; }
  }
}
.primary, #retry {
  background: var(--rmz-primary-action);
  color: var(--rmz-action-text);
  border-radius: var(--rmz-radius-control);
  min-height: var(--rmz-control-height);
  margin-top: var(--rmz-space-xl);
  padding: var(--rmz-space-md) var(--rmz-space-lg);
  gap: var(--rmz-space-md);
  font-size: 1.125rem;
  letter-spacing: -.015em;
}
.primary { width: 100%; }
.primary svg { color: var(--rmz-highlight); }
.primary:disabled, .primary:disabled svg, #retry:disabled {
  background: var(--rmz-subtle);
  color: var(--rmz-secondary-text);
}
.primary:enabled:hover, #retry:enabled:hover { text-decoration: none; outline: 2px solid var(--rmz-focus); outline-offset: 2px; }
.primary:enabled:active { outline-offset: 0; }
.options { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; margin-top: var(--rmz-space-sm); }
#resend { font-variant-numeric: tabular-nums; }
.switch { margin-top: var(--rmz-space-md); text-align: center; }
.switch a { display: inline-flex; align-items: center; min-height: var(--rmz-target); }
#company-toggle { font-size: var(--rmz-detail-size); text-decoration: underline; }
#use-email, #use-employer { width: 100%; margin-top: var(--rmz-space-sm); }
#use-employer {
  text-align: start;
  padding: var(--rmz-space-md) var(--rmz-space-sm);
  gap: var(--rmz-space-lg);
}
#use-employer > span {
  flex: 1;
  border-inline-start: var(--rmz-rule) solid var(--rmz-border);
  padding-inline-start: var(--rmz-space-lg);
}
#use-employer small {
  display: block;
  font-size: var(--rmz-detail-size);
  font-weight: 400;
  color: var(--rmz-secondary-text);
}
#use-employer svg:last-child { width: 1.125rem; height: 1.125rem; }
#employer-hint, #mfa-hint, #hint { margin-top: var(--rmz-space-sm); font-size: var(--rmz-detail-size); }
#employer-hint { display: flex; justify-content: space-between; gap: var(--rmz-space-xs); flex-wrap: wrap; }
#character-count { font-variant-numeric: tabular-nums; }
.verified, .private {
  display: flex;
  align-items: center;
  gap: var(--rmz-space-sm);
  margin-bottom: var(--rmz-space-md);
  font-weight: var(--rmz-label-weight);
  color: var(--rmz-positive);
}
#review-title:focus-visible, #switch-title:focus-visible, #exercises:focus-visible, #personas:focus-visible {
  outline: var(--rmz-focus-width) solid var(--rmz-focus);
  outline-offset: var(--rmz-space-xs);
}
#review p { font-size: var(--rmz-body-size); }
.case {
  background: var(--rmz-subtle);
  border-radius: var(--rmz-radius-small);
  padding: var(--rmz-space-lg);
  margin-block: var(--rmz-space-xl);
}
.case code { display: block; font-size: var(--rmz-detail-size); margin-top: var(--rmz-space-xs); user-select: all; }
#status:not(:empty), #error:not(:empty) { margin-top: var(--rmz-space-md); }
#error { color: var(--rmz-critical); }
#status { color: var(--rmz-text); }
.pilot {
  display: flex;
  align-items: center;
  gap: var(--rmz-space-lg);
  border-block: var(--rmz-rule) solid var(--rmz-border);
  margin-top: var(--rmz-space-3xl);
  padding: var(--rmz-space-lg) var(--rmz-space-sm);
}
.pilot div, nav a span {
  padding-inline-start: var(--rmz-space-lg);
  border-inline-start: var(--rmz-rule) solid var(--rmz-border);
}
.pilot p { font-size: var(--rmz-detail-size); }
form:has(#use-employer) .pilot { margin-top: var(--rmz-space-sm); }
details { border-bottom: var(--rmz-rule) solid var(--rmz-border); }
summary {
  cursor: pointer;
  min-height: var(--rmz-target);
  padding: var(--rmz-space-md) var(--rmz-space-sm);
  font-weight: var(--rmz-label-weight);
}
summary:hover { text-decoration: underline; text-underline-offset: .2em; }
details p { margin: 0 var(--rmz-space-sm) var(--rmz-space-md); }
details strong { color: var(--rmz-text); }
noscript { display: block; color: var(--rmz-critical); text-align: center; padding: var(--rmz-space-md); }

.launchpad {
  max-width: 76rem;
  margin-inline: auto;
  padding: max(var(--rmz-space-xl), env(safe-area-inset-top))
    max(var(--rmz-space-xl), 4vw, env(safe-area-inset-left), env(safe-area-inset-right))
    max(var(--rmz-space-3xl), env(safe-area-inset-bottom));
}
.launchpad header, .launchpad header > div, nav a {
  display: flex;
  align-items: center;
  gap: var(--rmz-space-lg);
}
.launchpad header {
  justify-content: space-between;
  flex-wrap: wrap;
  padding-bottom: var(--rmz-space-lg);
  border-bottom: var(--rmz-rule) solid var(--rmz-border);
  margin-bottom: var(--rmz-space-3xl);
}
.launchpad header > div > span {
  padding-inline-start: var(--rmz-space-lg);
  border-inline-start: 1px solid currentColor;
  font-weight: 550;
}
.launchpad .campus {
  height: clamp(8rem, 17vh, 12rem);
  border-radius: var(--rmz-radius-panel);
  background-position: center 58%;
  margin-top: var(--rmz-space-2xl);
}
nav {
  margin-top: var(--rmz-space-2xl);
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: clamp(2rem, 6vw, 6rem);
}
nav a {
  padding: var(--rmz-space-lg) var(--rmz-space-sm);
  border-bottom: var(--rmz-rule) solid var(--rmz-border);
  text-decoration: none;
  color: var(--rmz-text);
}
nav svg:first-child { width: 1.625rem; height: 1.625rem; }
nav svg:last-child { width: 1.125rem; height: 1.125rem; }
nav a span { flex: 1; display: grid; color: var(--rmz-secondary-text); font-weight: 400; }
nav strong { color: var(--rmz-text); font-weight: 620; font-size: 1.1875rem; letter-spacing: -.025em; }
nav a:hover, nav a:active { background: var(--rmz-subtle); }
nav a:focus-visible strong, nav a:hover strong { text-decoration: underline; }
.welcome {
  display: grid;
  grid-template-columns: 1.2fr 1fr;
  align-items: center;
  gap: var(--rmz-space-3xl);
}
.welcome .campus {
  margin: 0;
  height: 100%;
  min-height: 11rem;
  background-position: center 54%;
}
.private { font-size: var(--rmz-detail-size); }
.private svg { width: 1.125rem; height: 1.125rem; }
#opening { font-size: 1.125rem; max-width: 48ch; }
.jump { display: none; }
.workspace {
  margin-top: var(--rmz-space-3xl);
  display: grid;
  align-items: start;
  gap: var(--rmz-space-3xl);
}
.workspace:has(aside) { grid-template-columns: 2fr minmax(20rem, 1fr); }
.workspace h2 {
  font-size: var(--rmz-heading-size);
  margin: 0;
  line-height: 1.2;
  letter-spacing: -.025em;
}
.workspace nav { margin-top: var(--rmz-space-sm); gap: 0 var(--rmz-space-xl); }
.workspace nav a { gap: var(--rmz-space-md); min-height: 5.5rem; }
.workspace nav a span { padding-inline-start: var(--rmz-space-md); font-size: var(--rmz-detail-size); }
.workspace nav strong { font-size: 1.125rem; }
.duty { margin-top: var(--rmz-space-xl); font-size: var(--rmz-detail-size); }
#exercises {
  scroll-margin-top: var(--rmz-space-xl);
  background: var(--rmz-feature);
  color: var(--rmz-feature-text);
  padding: var(--rmz-space-2xl);
  border-radius: var(--rmz-radius-panel);
}
#guide-title { color: var(--rmz-highlight); margin-bottom: var(--rmz-space-lg); }
#exercises details { border: 0; border-top: var(--rmz-rule) solid var(--rmz-feature-muted); }
#exercises summary { padding-inline: 0; font-size: var(--rmz-body-size); }
#exercises summary:focus-visible { outline-color: var(--rmz-highlight); }
#exercises .jump { color: var(--rmz-feature-text); outline-color: var(--rmz-highlight); }
#exercises ol { margin: 0 0 var(--rmz-space-lg); padding-inline-start: var(--rmz-space-xl); }
#exercises li { color: var(--rmz-feature-muted); font-size: var(--rmz-detail-size); padding-inline-start: var(--rmz-space-xs); }
#exercises li + li { margin-top: var(--rmz-space-md); }
#exercises li::marker { color: var(--rmz-highlight); font-weight: var(--rmz-label-weight); }
#exercises strong { display: block; color: var(--rmz-feature-text); }
@container page (max-width: 62rem) {
  .workspace:has(aside) { grid-template-columns: 1fr; }
  .welcome { gap: var(--rmz-space-xl); }
  .jump { display: inline-flex; align-items: center; min-height: var(--rmz-target); }
}
@container page (max-width: 42rem) {
  .welcome { grid-template-columns: 1fr; gap: var(--rmz-space-sm); }
  .welcome .campus { min-height: 6rem; height: 20vw; }
  .workspace { margin-top: var(--rmz-space-2xl); }
  #exercises { padding: var(--rmz-space-lg); }
}
@media (max-width: 54rem), (max-aspect-ratio: 1/1) {
  .entry {
    --side: max(var(--rmz-space-xl), calc((100vw - 27rem) / 2), env(safe-area-inset-left), env(safe-area-inset-right));
    display: block;
  }
  .entry header {
    --inset: var(--rmz-space-xl);
    min-height: clamp(13rem, 35svh, 23rem);
    padding: max(var(--rmz-space-xl), env(safe-area-inset-top)) var(--side) var(--inset);
  }
  .entry:where(:has(#use-employer)) header { min-height: clamp(12rem, 28svh, 23rem); }
  .entry:has(#request[hidden]) header {
    background: none;
    color: var(--rmz-text);
    font-size: 1.75rem;
    min-height: auto;
    padding-bottom: var(--rmz-space-sm);
  }
  form {
    width: calc(100% - 2 * var(--side));
    margin-inline: var(--side);
    padding-block: var(--rmz-space-2xl) max(var(--rmz-space-3xl), env(safe-area-inset-bottom));
  }
  .choice { margin-top: var(--rmz-space-lg); }
  .field { margin-top: var(--rmz-space-xl); }
  .pilot { margin-top: var(--rmz-space-2xl); }
  nav { grid-template-columns: minmax(0, 1fr); margin-top: var(--rmz-space-sm); }
}
@media (max-width: 36rem) {
  .launchpad header { gap: var(--rmz-space-sm); padding-bottom: var(--rmz-space-md); margin-bottom: var(--rmz-space-xl); }
  .launchpad header > div { gap: var(--rmz-space-md); }
  .launchpad header > div > span { padding-inline-start: var(--rmz-space-md); font-size: var(--rmz-detail-size); }
  .launchpad .brand { font-size: 1.625rem; }
  #protected > .campus { margin-top: var(--rmz-space-lg); }
  #logout { font-size: var(--rmz-detail-size); }
  #logout span span { position: absolute; clip-path: inset(50%); height: 1px; width: 1px; overflow: hidden; }
  nav a { padding-inline: var(--rmz-space-xs); }
}
@media (max-height: 30rem) {
  .entry header { min-height: auto; font-size: 2rem; }
}
/* Reflow on enlarged type as well as narrow windows, without shrinking controls. */
@container page (max-width: 18rem) {
  .entry { --side: max(var(--rmz-space-sm), env(safe-area-inset-left), env(safe-area-inset-right)); }
  .launchpad { padding-inline: var(--rmz-space-sm); }
  .launchpad header > div { display: grid; }
  .launchpad header > div > span { border: 0; padding: 0; }
  .welcome h1 { font-size: var(--rmz-heading-size); }
  .choice { flex-wrap: wrap; gap: var(--rmz-space-sm); justify-content: space-between; }
  .primary, .pilot, #email { padding-inline: var(--rmz-space-xs); }
  .primary svg, .pilot svg, .address svg, #use-employer svg, nav svg:first-child { display: none; }
  #email::placeholder { color: transparent; }
  .pilot div, #use-employer > span, nav a span, .workspace nav a span { border: 0; padding: 0; }
  nav a, .workspace nav a, .launchpad header > div { gap: var(--rmz-space-xs); }
  .workspace nav { grid-template-columns: 1fr; }
  #exercises { padding: var(--rmz-space-sm); }
}
@media (forced-colors: active) {
  .choice input:checked + span { text-decoration: underline; }
  .primary, #retry { border: 2px solid ButtonText; }
  .primary svg { color: ButtonText; }
  .campus, .entry header { background-image: none; }
}
@media (prefers-contrast: more) {
  .campus, .entry header { background-image: none; }
  p, nav a span { color: var(--rmz-text); }
}
`;
