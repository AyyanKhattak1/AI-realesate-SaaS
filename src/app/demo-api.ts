import type { ApiResponseSuccess, ChatResponse, PropertySummary, SessionInitResponse, SessionRestoreResponse } from '../types/api.ts';
import type { PublicAgencySettings } from '../lib/validation/session.ts';

/** Preview-only agency fixture. This module is imported only by WidgetDemo. */
export const demoAgency: PublicAgencySettings = {
  agency_name: 'Northline Property',
  assistant_name: 'Mira',
  default_currency: 'GBP',
  timezone: 'Europe/London',
  brand_color: '#B88B55',
  logo_url: null,
  operating_hours: {
    monday: { start: '09:00', end: '18:00' },
    tuesday: { start: '09:00', end: '18:00' },
    wednesday: { start: '09:00', end: '18:00' },
    thursday: { start: '09:00', end: '18:00' },
    friday: { start: '09:00', end: '16:00' },
    saturday: null,
    sunday: null,
  },
};

/** Deterministic local records. These are explicitly fictional preview data. */
export const demoProperties: PropertySummary[] = [
  {
    id: 'preview-property-001',
    isDemoSample: true,
    title: 'DEMO SAMPLE — Camden Garden Flat',
    price: 725000,
    currency: 'GBP',
    bedrooms: 2,
    bathrooms: 1,
    city: 'London',
    community: 'Camden',
    propertyType: 'apartment',
    listingType: 'sale',
    primaryImageUrl: null,
    listingUrl: 'https://northline.example/listings/camden-garden-flat',
  },
  {
    id: 'preview-property-002',
    isDemoSample: true,
    title: 'DEMO SAMPLE — Greenwich Terraced-Style Home',
    price: 675000,
    currency: 'GBP',
    bedrooms: 3,
    bathrooms: 1.5,
    city: 'London',
    community: 'Greenwich',
    propertyType: 'townhouse',
    listingType: 'sale',
    primaryImageUrl: null,
    listingUrl: 'https://northline.example/listings/greenwich-terraced-style-home',
  },
  {
    id: 'preview-property-003',
    isDemoSample: true,
    title: 'DEMO SAMPLE — Hackney City Flat',
    price: 2200,
    currency: 'GBP',
    bedrooms: 1,
    bathrooms: 1,
    city: 'London',
    community: 'Hackney',
    propertyType: 'apartment',
    listingType: 'rent',
    primaryImageUrl: null,
    listingUrl: 'https://northline.example/listings/hackney-city-flat',
  },
];

/** Local-only conflict-checked demo slot fixture; no live schedule is consulted. */
export const demoViewingSlots = [
  { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', propertyId: demoProperties[0].id, startTime: '2026-12-15T10:00:00+00:00', endTime: '2026-12-15T11:00:00+00:00', timeZone: 'Europe/London' },
  { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', propertyId: demoProperties[0].id, startTime: '2026-12-15T14:00:00+00:00', endTime: '2026-12-15T15:00:00+00:00', timeZone: 'Europe/London' },
];

/** Creates an isolated controlled fetcher for one local preview session. */
export function createDemoFetch(): typeof fetch {
  // Preview state contains only workflow flags. Contact values are never retained by the demo.
  let demoQualified = false;
  let demoContactConsented = false;
  return async (input, init) => {
  const url = String(input);
  if (url.endsWith('/api/session/init')) {
    const body: ApiResponseSuccess<SessionInitResponse> = {
      success: true,
      data: {
        sessionToken: 'local-preview-session-token',
        sessionId: '11111111-1111-4111-8111-111111111111',
        conversationId: '22222222-2222-4222-8222-222222222222',
        agency: demoAgency,
      },
    };
    return Response.json(body);
  }

  if (url.endsWith('/api/session/restore')) {
    const body: ApiResponseSuccess<SessionRestoreResponse> = {
      success: true,
      data: {
        sessionId: '11111111-1111-4111-8111-111111111111',
        conversationId: '22222222-2222-4222-8222-222222222222',
        agency: demoAgency,
        messages: [],
      },
    };
    return Response.json(body);
  }

  if (url.endsWith('/api/lead/capture')) {
    const request = JSON.parse(String(init?.body ?? '{}')) as { consentToContact?: boolean; phone?: string };
    if (request.consentToContact !== true || typeof request.phone !== 'string' || request.phone.trim().length < 5) {
      return Response.json({ success: false, error: { code: 'BAD_REQUEST', message: 'Valid contact details and consent are required.' } }, { status: 400 });
    }
    demoContactConsented = true;
    return Response.json({ success: true, data: { captured: true } });
  }

  if (url.endsWith('/api/chat')) {
    const request = JSON.parse(String(init?.body ?? '{}')) as { message?: string };
    const message = request.message?.toLowerCase() ?? '';
    if (message.includes('fail')) {
      return Response.json({
        success: false,
        error: { code: 'SERVICE_UNAVAILABLE', message: 'The local preview simulated a temporary API failure.' },
      }, { status: 503 });
    }

    if (message.includes('empty') || message.includes('no results')) {
      const body: ApiResponseSuccess<ChatResponse> = {
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'The local preview returned no matching records.',
          suggestedProperties: [],
        },
      };
      return Response.json(body);
    }

    if (message.includes('malformed')) {
      const body = {
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'The local preview includes one malformed sample record; the widget omits it.',
          suggestedProperties: [demoProperties[0], { title: 'Incomplete preview record', price: 'unknown' }],
        },
      } as unknown as ApiResponseSuccess<ChatResponse>;
      return Response.json(body);
    }

    const selectedSlotId = (request as { selectedViewingSlotId?: string }).selectedViewingSlotId;
    if (selectedSlotId) {
      const slot = demoViewingSlots.find((candidate) => candidate.id === selectedSlotId);
      if (slot && demoQualified && demoContactConsented) {
        return Response.json({
          success: true,
          data: {
            sessionId: '11111111-1111-4111-8111-111111111111',
            message: `Local demo only: the viewing request for ${slot.startTime} was simulated. No real appointment was created.`,
            appointmentConfirmed: true,
            appointmentConfirmationSource: 'local_demo',
          },
        });
      }
      return Response.json({
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: slot
            ? 'This local demo simulates a viewing request only after property preferences and explicit contact consent. Contact details are optional; you can continue browsing without them.'
            : 'That demo viewing time is no longer available. Request current options.',
        },
      });
    }

    if (message.includes('viewing') || message.includes('available time')) {
      const body: ApiResponseSuccess<ChatResponse> = {
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'These are deterministic local-demo slots only; they are not live agency availability.',
          suggestedViewingSlots: demoViewingSlots,
          appointmentPrompt: true,
        },
      };
      return Response.json(body);
    }

    if (message.includes('buy') || message.includes('rent') || message.includes('budget') || message.includes('bedroom') || message.includes('apartment') || message.includes('villa')) {
      demoQualified = true;
      return Response.json({
        success: true,
        data: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          message: 'Thanks, I have recorded those demo-only preferences. You can skip contact details and keep exploring properties.',
          leadCaptured: false,
        },
      });
    }

    const body: ApiResponseSuccess<ChatResponse> = {
      success: true,
      data: {
        sessionId: '11111111-1111-4111-8111-111111111111',
        message: 'Two fictional property records from the local preview catalog:',
        suggestedProperties: demoProperties,
      },
    };
    return Response.json(body);
  }

  return Response.json({ success: false, error: { code: 'NOT_FOUND', message: 'Preview endpoint not found.' } }, { status: 404 });
  };
}

/** Singleton retained for deterministic script tests; WidgetDemo gets its own instance. */
export const demoFetch: typeof fetch = createDemoFetch();
