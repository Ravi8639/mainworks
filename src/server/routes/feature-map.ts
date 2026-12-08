import { defineRoutes } from '../routes.js';
import { readAppOnboarding } from '../../app-feature-check.js';
import { extractFeatureMap } from '../../feature-map/extract.js';
import { servingCheckout } from '../serving-checkout.js';

/** GY-5392: the living Feature Map, derived on each read from the work ledger and the served checkout's declared features. */
export const featureMapRoutes = defineRoutes('feature-map', [
  { method: 'GET', path: '/api/feature-map', async handle({ services, operatorVisible }) {
    const { servingRoot } = servingCheckout(services.engine);
    return extractFeatureMap({
      work: operatorVisible(await services.engine.store.fleet()),
      appFeatures: servingRoot ? readAppOnboarding(servingRoot).features : [],
      now: new Date(),
    });
  } },
]);
