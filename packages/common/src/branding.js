/**
 * Centralized White-Label Branding Configuration
 *
 * Configures customer-facing brand identity across checkout-portal,
 * payment-api, and banking observers.
 */
export const BRANDING_CONFIG = Object.freeze({
  businessName: 'UPI Flow Sandbox',
  poweredBy: 'UPI Flow',
  appName: 'UPI Flow',
  supportEmail: 'support@upiflow.local',
  supportEmails: Object.freeze([]),
  supportPhone: '',
  supportMobiles: Object.freeze([]),
  logoUrl: null,
  primaryColor: '#f47735',
  sidebarNotice: 'Development mode · payment status is not settlement proof',
  trustBadgeText: 'Development mode',
  counterInstructions: 'Please visit the billing counter and present this screen to the cashier.',
  cardCounterInstructions: 'Please swipe, insert, or tap your credit or debit card on the store POS terminal at the billing desk.',
});
