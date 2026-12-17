// Keep one implementation so the sandbox can load register.js in isolation.
export {
  canonicalClaimPath,
  DEFAULT_CASE_POLICY,
  leaseKeyForPath,
  leaseLocations,
  sha256Hex,
  VALID_CASE_POLICIES,
} from '../hooks/register.js';
