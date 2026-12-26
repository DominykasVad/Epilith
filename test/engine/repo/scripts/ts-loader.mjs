import { registerHooks } from "node:module";

// Allows Node 26 test worker scripts to import src/**/*.ts files that use NodeNext .js specifiers.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
        const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
        try {
          return nextResolve(tsSpecifier, context);
        } catch {
          // Fall through and throw the original error.
        }
      }
      throw error;
    }
  },
});
