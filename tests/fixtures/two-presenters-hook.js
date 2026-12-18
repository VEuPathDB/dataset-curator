import { registerHooks } from 'node:module';

// While TWO_PRESENTERS_TYPE is set, the registry loads genome-assembly as a type rendering two presenters.
const fake = new URL('./two-presenters-type.js', import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (process.env.TWO_PRESENTERS_TYPE && specifier === './genome-assembly.js' && context.parentURL?.endsWith('/dataset-types/index.js')) {
      return { url: fake, shortCircuit: true };
    }
    return next(specifier, context);
  }
});
