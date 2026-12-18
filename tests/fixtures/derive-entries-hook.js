import { registerHooks } from 'node:module';

// The registry loads genome-assembly as a type that derives its entries at propose.
const fake = new URL('./derive-entries-type.js', import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './genome-assembly.js' && context.parentURL?.endsWith('/dataset-types/index.js')) {
      return { url: fake, shortCircuit: true };
    }
    return next(specifier, context);
  }
});
