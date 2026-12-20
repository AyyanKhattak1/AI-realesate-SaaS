/** Node-only test adapter: Next.js enforces the real `server-only` marker at build time. */
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'server-only') {
    return { url: 'data:text/javascript,export%20{}', shortCircuit: true };
  }
  if (specifier === 'next/headers') {
    return { url: 'data:text/javascript,export%20const%20cookies%20=%20async%20()%20=>%20({});', shortCircuit: true };
  }
  if (specifier === 'next/server') {
    return nextResolve('next/server.js', context);
  }
  return nextResolve(specifier, context);
}
