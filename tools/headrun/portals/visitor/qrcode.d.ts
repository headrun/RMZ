// Public matrix API used by the pilot presenter. No file or URL renderers.
declare module 'qrcode' {
  export function create(text: string): {
    modules: { readonly size: number; readonly data: Uint8Array };
  };
}
