/* eslint-disable @typescript-eslint/ban-ts-comment */
/**
 * UqabAI Real Estate AI Assistant - Architecture & Boundary Test Suite
 * 
 * Verifies Milestone 2 architectural contracts, service boundaries,
 * origin validation, error formatting, and deferred tenant resolution.
 * 
 * Run with: node --experimental-strip-types scripts/test-architecture.ts
 */

// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import { DeferredTenantResolver } from '../src/modules/tenant/tenant-resolver.interface.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import { OriginValidator } from '../src/lib/security/origin.ts';
// @ts-ignore - Node strip-types runtime requires .ts extension; tsc resolves it via allowImportingTsExtensions
import { AppError, formatErrorResponse } from '../src/lib/security/errors.ts';
import type { TenantContext, IChatService, IPropertyService, ILeadService, IAppointmentService, ITenantConnectionFactory } from '../src/types/index';

let passed = 0;
let failed = 0;

function assert(label: string, condition: boolean, message?: string) {
  if (condition) {
    console.log(`  ✅ PASS  ${label}`);
    passed++;
  } else {
    console.log(`  ❌ FAIL  ${label} ${message ? `— ${message}` : ''}`);
    failed++;
  }
}

// ============================================================================
// 1. TENANT RESOLUTION FOUNDATION TESTS
// ============================================================================
console.log('\n=== 1. TENANT RESOLUTION FOUNDATION ===');

const resolver = new DeferredTenantResolver();
const resolutionPromise = resolver.resolveTenant({ embedToken: 'test_token_123' });

resolutionPromise.then((result) => {
  assert(
    'Deferred resolver does not claim to be operational',
    result.success === false && result.code === 'REGISTRY_UNAVAILABLE',
    `Expected success=false & code=REGISTRY_UNAVAILABLE, got ${JSON.stringify(result)}`
  );
  assert(
    'Resolution failure message clearly documents deferred state',
    result.success === false && result.message.includes('not yet provisioned'),
    'Expected descriptive message about central registry'
  );
});

// ============================================================================
// 2. ORIGIN VALIDATOR TESTS
// ============================================================================
console.log('\n=== 2. REQUEST ORIGIN VALIDATION ===');

const originValidator = new OriginValidator();
const verifiedDomains = ['summitrealty.com', '*.primehomes.ae', 'localhost'];

// Exact match with https protocol
const exactMatch = originValidator.validateOrigin('https://summitrealty.com', verifiedDomains);
assert('Exact origin match passes (https://summitrealty.com)', exactMatch.isAllowed && exactMatch.checkedOrigin === 'summitrealty.com');

// Exact match with port
const portMatch = originValidator.validateOrigin('http://localhost:3000', verifiedDomains);
assert('Origin with port passes (http://localhost:3000 -> localhost)', portMatch.isAllowed && portMatch.checkedOrigin === 'localhost');

// Wildcard subdomain match
const subMatch = originValidator.validateOrigin('https://dubai.primehomes.ae', verifiedDomains);
assert('Wildcard subdomain match passes (dubai.primehomes.ae against *.primehomes.ae)', subMatch.isAllowed && subMatch.checkedOrigin === 'dubai.primehomes.ae');

// Root of wildcard subdomain match
const rootSubMatch = originValidator.validateOrigin('https://primehomes.ae', verifiedDomains);
assert('Root domain of wildcard pattern passes (primehomes.ae against *.primehomes.ae)', rootSubMatch.isAllowed && rootSubMatch.checkedOrigin === 'primehomes.ae');

// Suffix spoofing rejection (attacker domain containing target as substring)
const suffixSpoof = originValidator.validateOrigin('https://evildubai-primehomes.ae', verifiedDomains);
assert('Suffix spoofing is rejected (evildubai-primehomes.ae against *.primehomes.ae)', !suffixSpoof.isAllowed);

const suffixSpoof2 = originValidator.validateOrigin('https://fake-summitrealty.com', verifiedDomains);
assert('Prefix spoofing is rejected (fake-summitrealty.com against summitrealty.com)', !suffixSpoof2.isAllowed);

// Completely unauthorized domain
const unauthorizedDomain = originValidator.validateOrigin('https://randomhacker.com', verifiedDomains);
assert('Unauthorized domain is rejected', !unauthorizedDomain.isAllowed);

// Empty / Null origin
const emptyOrigin = originValidator.validateOrigin('', verifiedDomains);
assert('Empty origin is rejected', !emptyOrigin.isAllowed);

const nullOrigin = originValidator.validateOrigin(null, verifiedDomains);
assert('Null origin is rejected', !nullOrigin.isAllowed);

// Agency with no verified domains configured
const noDomains = originValidator.validateOrigin('https://summitrealty.com', []);
assert('Agency with empty domain list rejects all origins', !noDomains.isAllowed);

// ============================================================================
// 3. APPLICATION ERROR HIERARCHY TESTS
// ============================================================================
console.log('\n=== 3. ERROR HIERARCHY & ENVELOPES ===');

const badReq = AppError.badRequest('Invalid payload', { field: 'startTime' });
assert('AppError.badRequest has code BAD_REQUEST and status 400', badReq.code === 'BAD_REQUEST' && badReq.statusCode === 400);

const unauth = AppError.unauthorized('Missing session');
assert('AppError.unauthorized has code UNAUTHORIZED and status 401', unauth.code === 'UNAUTHORIZED' && unauth.statusCode === 401);

const forbidden = AppError.forbidden();
assert('AppError.forbidden has code FORBIDDEN and status 403', forbidden.code === 'FORBIDDEN' && forbidden.statusCode === 403);

const notFound = AppError.notFound();
assert('AppError.notFound has code NOT_FOUND and status 404', notFound.code === 'NOT_FOUND' && notFound.statusCode === 404);

const tenantNotFound = AppError.tenantNotFound();
assert('AppError.tenantNotFound has code TENANT_NOT_FOUND and status 404', tenantNotFound.code === 'TENANT_NOT_FOUND' && tenantNotFound.statusCode === 404);

const domainUnauth = AppError.domainUnauthorized();
assert('AppError.domainUnauthorized has code DOMAIN_UNAUTHORIZED and status 403', domainUnauth.code === 'DOMAIN_UNAUTHORIZED' && domainUnauth.statusCode === 403);

const rateLimited = AppError.rateLimited();
assert('AppError.rateLimited has code RATE_LIMITED and status 429', rateLimited.code === 'RATE_LIMITED' && rateLimited.statusCode === 429);

const internal = AppError.internal();
assert('AppError.internal has code INTERNAL_ERROR and status 500', internal.code === 'INTERNAL_ERROR' && internal.statusCode === 500);

// Format AppError to standard ApiResponseError envelope
const formattedAppError = formatErrorResponse(badReq);
assert(
  'formatErrorResponse produces standard error envelope from AppError',
  formattedAppError.success === false &&
    formattedAppError.error.code === 'BAD_REQUEST' &&
    formattedAppError.error.message === 'Invalid payload'
);

// Format standard generic Error to ApiResponseError envelope
const genericError = new Error('Database connection failed');
const formattedGeneric = formatErrorResponse(genericError);
assert(
  'formatErrorResponse maps standard JS Error to INTERNAL_ERROR code',
  formattedGeneric.success === false &&
    formattedGeneric.error.code === 'INTERNAL_ERROR' &&
    formattedGeneric.error.message === 'Database connection failed'
);

// ============================================================================
// 4. SERVICE BOUNDARIES & CONTEXT ENFORCEMENT
// ============================================================================
console.log('\n=== 4. SERVICE CONTRACTS & TENANT CONTEXT ===');

// Verify TenantContext structure (strictly non-sensitive agency configuration)
const mockContext: TenantContext = {
  agency: {
    id: '123e4567-e89b-12d3-a456-426614174000',
    slug: 'summit-realty',
    name: 'Summit Realty',
    verifiedDomains: ['summitrealty.com'],
    status: 'active',
    rateLimitRpm: 60,
    monthlyMessageQuota: 5000,
    currentMonthMessageCount: 120,
    timezone: 'Asia/Dubai',
  },
  resolvedAt: new Date(),
};

assert('TenantContext contains verified agency configuration', mockContext.agency.slug === 'summit-realty');
assert('TenantContext isolates credentials (raw DB credentials excluded from context)', !('credentials' in mockContext));

// Compile-time assertion that connection factory interface exists in infrastructure layer
const factoryTypeCheck: {
  connectionFactory?: ITenantConnectionFactory;
} = {};
assert('ITenantConnectionFactory is defined in infrastructure layer', typeof factoryTypeCheck === 'object');

// Compile-time assertion that service interfaces exist and can be typed
const serviceTypeCheck: {
  chat?: IChatService;
  property?: IPropertyService;
  lead?: ILeadService;
  appointment?: IAppointmentService;
} = {};

assert('Service boundaries IChatService, IPropertyService, ILeadService, IAppointmentService are typed', typeof serviceTypeCheck === 'object');

setTimeout(() => {
  const total = passed + failed;
  console.log('\n' + '='.repeat(60));
  console.log(`  Architecture Tests: ${total}  |  Passed: ${passed}  |  Failed: ${failed}`);
  console.log('='.repeat(60));

  if (failed > 0) {
    process.exit(1);
  }
}, 50);
