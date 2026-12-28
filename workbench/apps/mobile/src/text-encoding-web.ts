// Browsers already provide TextEncoder/TextDecoder natively. Aliasing
// text-encoding to this module on web avoids bundling its ~600 KB character
// tables in the initial bundle; native Hermes keeps the original polyfill.
export const TextEncoder = globalThis.TextEncoder;
export const TextDecoder = globalThis.TextDecoder;
