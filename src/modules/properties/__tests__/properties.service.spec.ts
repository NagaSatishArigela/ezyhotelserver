import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  BookingPolicy,
  BusinessEntity,
  DocumentStatus,
  DocumentType,
  Property,
  PropertyCategory,
  PropertyStatus,
  PropertyType,
  RoomTypeCategory,
} from '@prisma/client';
import { DOMAIN_EVENTS } from '../../../common/events/domain-events';
import { ComplianceSummary } from '../compliance/compliance.service';
import { PropertiesService } from '../properties.service';

const now = new Date('2026-06-11T00:00:00.000Z');

function buildProperty(overrides: Partial<Property> = {}): Property {
  return {
    id: 'prop-1',
    name: 'Untitled property',
    ownerId: 'owner-1',
    createdAt: now,
    updatedAt: now,
    status: PropertyStatus.draft,
    draftStep: null,
    draftData: null,
    submissionRef: null,
    submittedAt: null,
    revisionCount: 0,
    revisionNotes: null,
    propertyType: null,
    bookingPolicy: null,
    category: null,
    description: null,
    ownerFirstName: null,
    ownerMiddleName: null,
    ownerLastName: null,
    addressLine1: null,
    addressLine2: null,
    city: null,
    state: null,
    pincode: null,
    landmark: null,
    specialNote: null,
    latitude: null,
    longitude: null,
    amenities: [],
    houseRules: null,
    minBookingHours: null,
    defaultCheckinTime: null,
    defaultCheckoutTime: null,
    seatingCapacity: null,
    cleaningBufferMinutes: 30,
    checkinFrom: '06:00',
    checkinTo: '22:00',
    nightDesk: false,
    requireGuestId: true,
    managersSeeRevenue: false,
    couplesWelcome: true,
    localIdAccepted: false,
    minGuestAge: 18,
    dailyReportEmail: true,
    whatsappAlerts: true,
    deletionRequestedAt: null,
    deletionScheduledFor: null,
    deletionTrack: null,
    isActive: true,
    ...overrides,
  } as Property;
}

const step1Hourly = {
  propertyName: 'Sunrise Hotel',
  receptionMobile: '9876543210',
  propertyType: PropertyType.hotel,
  bookingPolicy: BookingPolicy.hourly,
  businessEntity: BusinessEntity.individual,
  ownerFirstName: 'Ravi',
  ownerLastName: 'Kumar',
  category: PropertyCategory.mid,
};

const step2 = {
  latitude: 12.9716,
  longitude: 77.5946,
  addressLine1: '123 MG Road area',
  addressLine2: 'Near central park, opposite the mall',
  pincode: '560001',
  city: 'Bengaluru',
  state: 'Karnataka',
};

const houseRules = {
  couple_friendly: 'yes',
  pet_friendly: 'no',
  party_allowed: 'no',
  alcohol_allowed: 'not_allowed',
  smoking_allowed: 'no',
  bachelor_groups: 'yes',
  id_proof_required: 'yes',
  outside_food: 'on_request',
};

const step3Hourly = {
  rooms: [
    { type: RoomTypeCategory.ac, count: 2, hourlyRate: 500, maxOccupancy: 2 },
    { type: RoomTypeCategory.nonac, count: 0 },
  ],
  minBookingHours: '2',
  amenities: ['WiFi'],
  houseRules,
};

const step4 = {
  photos: [{ category: 'exterior', url: 'https://example.com/1.jpg' }],
};

const complianceSummary: ComplianceSummary = {
  legalBusinessName: 'Sunrise Hospitality',
  gstinMasked: '29***********3Z5',
  panMasked: '*****1234F',
  bankAccountNumberMasked: '*****6789',
  ifsc: 'HDFC0000123',
  accountHolderName: 'Ravi Kumar',
  documents: [
    DocumentType.pan_card,
    DocumentType.id_proof,
    DocumentType.id_proof_back,
    DocumentType.rental_agreement,
    DocumentType.cancelled_cheque,
    DocumentType.trade_license,
  ].map(type => ({ type, status: DocumentStatus.pending, expiresAt: null })),
};

function fullDraftData(overrides: Record<string, unknown> = {}) {
  return {
    step1: step1Hourly,
    step2,
    step3: step3Hourly,
    step4,
    ...overrides,
  };
}

describe(PropertiesService.name, () => {
  const repo = {
    findRoomTypes: jest.fn(),
    findPhotos: jest.fn(),
    create: jest.fn(),
    findById: jest.fn(),
    update: jest.fn(),
    createOwnerRole: jest.fn(),
    replaceRoomTypes: jest.fn(),
    updateRoomType: jest.fn(),
    replacePhotos: jest.fn(),
    generateSubmissionRef: jest.fn(),
    findRoomType: jest.fn(),
    getRoomRateRules: jest.fn(),
    updateRoomTypeGuarded: jest.fn(),
  };
  const compliance = {
    saveStep5: jest.fn(),
    getSummary: jest.fn(),
  };
  const events = {
    emit: jest.fn(),
    on: jest.fn(),
  };

  let service: PropertiesService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PropertiesService(repo as never, compliance as never, events as never);
    repo.findRoomTypes.mockResolvedValue([{ type: 'ac', count: 2, hourlyRatePaise: 50000, fulldayRatePaise: null, maxOccupancy: 2 }]);
    repo.findPhotos.mockResolvedValue([{ category: 'exterior', url: 'https://example.com/1.jpg', isPrimary: true, sortOrder: 0 }]);
    repo.replaceRoomTypes.mockResolvedValue(undefined);
    repo.replacePhotos.mockResolvedValue(undefined);
    repo.getRoomRateRules.mockResolvedValue({
      hourlyRateMinPaise: 10000,
      hourlyRateMaxPaise: 500000,
      dayToHourlyMinRatio: 4,
    });
  });

  it('preserves the larger capacity of a live dormitory and rejects capacity above its bed count', async () => {
    repo.findById.mockResolvedValue(buildProperty({ status: PropertyStatus.approved }));
    repo.findRoomTypes.mockResolvedValue([{ id: 'room-dorm', type: RoomTypeCategory.dorm, dormitory: { totalBeds: 24 } }]);
    repo.updateRoomTypeGuarded.mockResolvedValue({ kind: 'updated', room: { id: 'room-dorm', maxOccupancy: 24 } });
    await expect(service.updateRoom('prop-1', 'room-dorm', { maxOccupancy: 24 })).resolves.toMatchObject({ maxOccupancy: 24 });
    await expect(service.updateRoom('prop-1', 'room-dorm', { maxOccupancy: 25 })).rejects.toThrow(BadRequestException);
  });

  it('keeps the regular-room occupancy ceiling and handles unknown room IDs', async () => {
    repo.findById.mockResolvedValue(buildProperty({ status: PropertyStatus.approved }));
    repo.findRoomTypes.mockResolvedValue([{ id: 'room-ac', type: RoomTypeCategory.ac }]);
    await expect(service.updateRoom('prop-1', 'room-ac', { maxOccupancy: 21 })).rejects.toThrow(BadRequestException);
    await expect(service.updateRoom('prop-1', 'wrong-room', { maxOccupancy: 2 })).rejects.toThrow(NotFoundException);
  });

  describe('createDraft', () => {
    it('creates an application without granting operational OWNER membership', async () => {
      repo.create.mockResolvedValue(buildProperty({ id: 'prop-1' }));
      repo.createOwnerRole.mockResolvedValue(undefined);

      const result = await service.createDraft('owner-1');

      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Untitled property', ownerId: 'owner-1', status: PropertyStatus.draft }),
      );
      expect(repo.createOwnerRole).not.toHaveBeenCalled();
      expect(result).toEqual({ propertyId: 'prop-1' });
    });
  });

  describe('getDraft', () => {
    it('throws NotFoundException for an unknown property', async () => {
      repo.findById.mockResolvedValue(null);
      await expect(service.getDraft('missing')).rejects.toThrow(NotFoundException);
    });

    it('returns the draft state with the compliance summary', async () => {
      const property = buildProperty({ draftStep: 2, draftData: { step1: step1Hourly } });
      repo.findById.mockResolvedValue(property);
      compliance.getSummary.mockResolvedValue(null);

      const result = await service.getDraft('prop-1');

      expect(result).toEqual({
        propertyId: 'prop-1',
        status: PropertyStatus.draft,
        draftStep: 2,
        draftData: { step1: step1Hourly },
        compliance: null,
      });
    });
  });

  describe('restoring submitted applications', () => {
    function submitted() {
      return buildProperty({ ...step2, latitude: step2.latitude as never, longitude: step2.longitude as never,
        name: step1Hourly.propertyName, propertyType: step1Hourly.propertyType,
        receptionMobile: step1Hourly.receptionMobile,
        bookingPolicy: step1Hourly.bookingPolicy, businessEntity: step1Hourly.businessEntity,
        ownerFirstName: 'Ravi', ownerLastName: 'Kumar', category: step1Hourly.category,
        status: PropertyStatus.needs_revision, submittedAt: now, submissionRef: 'REF-1',
        amenities: ['wifi'], houseRules, minBookingHours: 2 });
    }
    it('restores canonical rooms/photos and keeps compliance masked after draft clearing', async () => {
      repo.findById.mockResolvedValue(submitted());
      compliance.getSummary.mockResolvedValue(complianceSummary);
      const result = await service.getDraft('prop-1');
      expect(result.draftData.step1).toEqual(expect.objectContaining(step1Hourly));
      expect(result.draftData.step2).toEqual(expect.objectContaining(step2));
      expect(result.draftData.step3).toEqual(expect.objectContaining({ minBookingHours: '2', rooms: [{ type: 'ac', count: 2, maxOccupancy: 2, hourlyRate: 500 }] }));
      expect(result.draftData.step4).toEqual({ photos: [{ category: 'exterior', url: 'https://example.com/1.jpg', isPrimary: true, sortOrder: 0 }] });
      expect(result.compliance).toEqual(complianceSummary);
      expect(result.compliance).not.toHaveProperty('bankAccountNumber');
    });
    it('preserves canonical sections when saving one revision step', async () => {
      repo.findById.mockResolvedValue(submitted());
      repo.update.mockImplementation(async (_id, data) => ({ ...submitted(), ...data }));
      await service.saveStep('prop-1', 1, { ...step1Hourly, propertyName: 'Revised name' });
      expect(repo.update).toHaveBeenCalledWith('prop-1', expect.objectContaining({ draftData: expect.objectContaining({
        step1: expect.objectContaining({ propertyName: 'Revised name' }),
        step2: expect.objectContaining({ city: 'Bengaluru' }),
        step3: expect.objectContaining({ minBookingHours: '2' }), step4: expect.any(Object),
      }) }));
    });
    it('overlays saved revision data instead of overwriting it with old property columns', async () => {
      repo.findById.mockResolvedValue({ ...submitted(), draftData: { step1: { ...step1Hourly, propertyName: 'Revised name' } } });
      const result = await service.getDraft('prop-1');
      expect(result.draftData.step1).toEqual(expect.objectContaining({ propertyName: 'Revised name' }));
    });
    it('resubmits canonical application data without requiring unchanged steps to be rewritten', async () => {
      repo.findById.mockResolvedValue(submitted());
      compliance.getSummary.mockResolvedValue(complianceSummary);
      repo.update.mockResolvedValue({ ...submitted(), status: PropertyStatus.pending_review });
      const result = await service.revise('prop-1');
      expect(result.status).toBe(PropertyStatus.pending_review);
      expect(repo.replaceRoomTypes).toHaveBeenCalledWith('prop-1', [expect.objectContaining({ hourlyRatePaise: 50000 })]);
    });
  });

  describe('saveStep', () => {
    it('rejects an out-of-range step number', async () => {
      repo.findById.mockResolvedValue(buildProperty());
      await expect(service.saveStep('prop-1', 6, {})).rejects.toThrow(BadRequestException);
    });

    it('rejects edits while the property is pending review', async () => {
      repo.findById.mockResolvedValue(buildProperty({ status: PropertyStatus.pending_review }));
      await expect(service.saveStep('prop-1', 1, step1Hourly)).rejects.toThrow(ConflictException);
    });

    it('saves step 1 and syncs the canonical name column', async () => {
      const property = buildProperty();
      repo.findById.mockResolvedValue(property);
      repo.update.mockResolvedValue(
        buildProperty({ draftStep: 1, draftData: { step1: step1Hourly }, name: step1Hourly.propertyName }),
      );

      const result = await service.saveStep('prop-1', 1, step1Hourly);

      expect(repo.update).toHaveBeenCalledWith(
        'prop-1',
        expect.objectContaining({
          name: step1Hourly.propertyName,
          draftStep: 1,
          draftData: expect.objectContaining({ step1: expect.objectContaining(step1Hourly) }),
        }),
      );
      expect(result.draftStep).toBe(1);
    });

    it('saves partial step 1 owner names without imposing a surname format', async () => {
      const property = buildProperty({ draftData: { step1: { businessEntity: BusinessEntity.individual } } });
      repo.findById.mockResolvedValue(property);
      repo.update.mockImplementation(async (_id, data) => buildProperty(data as Partial<Property>));

      await service.saveStep('prop-1', 1, { ownerFirstName: "O'Neil #1" });

      expect(repo.update).toHaveBeenCalledWith('prop-1', expect.objectContaining({
        draftData: expect.objectContaining({
          step1: expect.objectContaining({
            businessEntity: BusinessEntity.individual,
            ownerFirstName: "O'Neil #1",
          }),
        }),
      }));
    });

    it('rejects step 1 with an invalid propertyType', async () => {
      repo.findById.mockResolvedValue(buildProperty());
      await expect(
        service.saveStep('prop-1', 1, { ...step1Hourly, propertyType: 'castle' }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ step: 1 }),
      });
    });

    it.each([PropertyType.guest_house, PropertyType.lodge, PropertyType.dormitory])(
      'accepts the %s stay type',
      async propertyType => {
        repo.findById.mockResolvedValue(buildProperty());
        repo.update.mockResolvedValue(buildProperty({ draftStep: 1 }));

        await expect(service.saveStep('prop-1', 1, { propertyType })).resolves.toMatchObject({
          draftStep: 1,
        });
      },
    );

    it('rejects step 3 when no room type has a count > 0', async () => {
      repo.findById.mockResolvedValue(buildProperty());
      const payload = { ...step3Hourly, rooms: [{ type: RoomTypeCategory.ac, count: 0 }] };

      await expect(service.saveStep('prop-1', 3, payload)).rejects.toMatchObject({
        response: expect.objectContaining({
          step: 3,
          errors: [expect.objectContaining({ field: 'rooms' })],
        }),
      });
    });

    it('rejects step 4 when a category has more than 10 photos', async () => {
      repo.findById.mockResolvedValue(buildProperty());
      const photos = Array.from({ length: 11 }, (_, i) => ({
        category: 'exterior',
        url: `https://example.com/${i}.jpg`,
      }));

      await expect(service.saveStep('prop-1', 4, { photos })).rejects.toMatchObject({
        response: expect.objectContaining({ step: 4 }),
      });
    });

    it('delegates step 5 to the compliance service', async () => {
      const property = buildProperty();
      repo.findById.mockResolvedValue(property);
      compliance.saveStep5.mockResolvedValue(complianceSummary);
      repo.update.mockResolvedValue(buildProperty({ draftStep: 5 }));

      const step5Body = {
        gstin: '29ABCDE1234F1Z5',
        legalBusinessName: 'Sunrise Hospitality',
        pan: 'ABCDE1234F',
        bankAccountNumber: '123456789012',
        ifsc: 'HDFC0000123',
        accountHolderName: 'Ravi Kumar',
        tcAccepted: true,
        formCAcknowledged: true,
      };

      const result = await service.saveStep('prop-1', 5, step5Body);

      expect(compliance.saveStep5).toHaveBeenCalledWith('prop-1', expect.objectContaining(step5Body));
      expect(result.compliance).toBe(complianceSummary);
      expect(repo.update).toHaveBeenCalledWith('prop-1', { draftStep: 5 });
    });
  });

  describe('submit', () => {
    it('rejects properties that are not in draft', async () => {
      repo.findById.mockResolvedValue(buildProperty({ status: PropertyStatus.pending_review }));
      await expect(service.submit('prop-1')).rejects.toThrow(ConflictException);
    });

    it('rejects when an earlier step is missing from draftData', async () => {
      repo.findById.mockResolvedValue(buildProperty({ draftData: fullDraftData({ step2: undefined }) }));
      await expect(service.submit('prop-1')).rejects.toMatchObject({
        response: expect.objectContaining({ step: 2 }),
      });
    });

    it('rejects when step 5 (compliance) is incomplete', async () => {
      repo.findById.mockResolvedValue(buildProperty({ draftData: fullDraftData() }));
      compliance.getSummary.mockResolvedValue(null);

      await expect(service.submit('prop-1')).rejects.toMatchObject({
        response: expect.objectContaining({ step: 5 }),
      });
    });

    it('rejects when an entity-required KYC document is missing', async () => {
      repo.findById.mockResolvedValue(buildProperty({
        draftData: fullDraftData({
          step1: { ...step1Hourly, businessEntity: BusinessEntity.partnership },
        }),
      }));
      compliance.getSummary.mockResolvedValue({
        ...complianceSummary,
        documents: [
          { type: DocumentType.pan_card, status: DocumentStatus.pending, expiresAt: null },
          { type: DocumentType.id_proof, status: DocumentStatus.pending, expiresAt: null },
          { type: DocumentType.rental_agreement, status: DocumentStatus.pending, expiresAt: null },
          { type: DocumentType.cancelled_cheque, status: DocumentStatus.pending, expiresAt: null },
          { type: DocumentType.trade_license, status: DocumentStatus.pending, expiresAt: null },
        ],
      });

      await expect(service.submit('prop-1')).rejects.toMatchObject({
        response: expect.objectContaining({
          step: 5,
          errors: expect.arrayContaining([
            expect.objectContaining({ field: 'documents', constraints: ['Partnership deed is required for partnership entities'] }),
          ]),
        }),
      });
    });

    it('rejects when minBookingHours is missing for a non-fullday booking policy', async () => {
      repo.findById.mockResolvedValue(
        buildProperty({
          draftData: fullDraftData({ step3: { ...step3Hourly, minBookingHours: undefined } }),
        }),
      );
      compliance.getSummary.mockResolvedValue(complianceSummary);

      await expect(service.submit('prop-1')).rejects.toMatchObject({
        response: expect.objectContaining({
          step: 3,
          errors: [expect.objectContaining({ field: 'minBookingHours' })],
        }),
      });
    });

    it('rejects when a counted room is missing the rate required by the booking policy', async () => {
      repo.findById.mockResolvedValue(
        buildProperty({
          draftData: fullDraftData({
            step3: {
              ...step3Hourly,
              rooms: [{ type: RoomTypeCategory.ac, count: 1, maxOccupancy: 2 }],
            },
          }),
        }),
      );
      compliance.getSummary.mockResolvedValue(complianceSummary);

      await expect(service.submit('prop-1')).rejects.toMatchObject({
        response: expect.objectContaining({
          step: 3,
          errors: [expect.objectContaining({ field: 'rooms[0].hourlyRate' })],
        }),
      });
    });

    it('rejects banquet properties without a seatingCapacity', async () => {
      repo.findById.mockResolvedValue(
        buildProperty({
          draftData: fullDraftData({
            step1: { ...step1Hourly, propertyType: PropertyType.banquet },
          }),
        }),
      );
      compliance.getSummary.mockResolvedValue(complianceSummary);

      await expect(service.submit('prop-1')).rejects.toMatchObject({
        response: expect.objectContaining({
          step: 3,
          errors: [expect.objectContaining({ field: 'seatingCapacity' })],
        }),
      });
    });

    it('allows submission when the optional fire safety certificate is missing', async () => {
      repo.findById.mockResolvedValue(buildProperty({ draftData: fullDraftData(), draftStep: 5 }));
      compliance.getSummary.mockResolvedValue(complianceSummary);
      repo.generateSubmissionRef.mockResolvedValue('PPH-2026-00002');
      repo.update.mockResolvedValue(buildProperty({ status: PropertyStatus.pending_review }));

      await expect(service.submit('prop-1')).resolves.toMatchObject({
        status: PropertyStatus.pending_review,
      });
    });

    it.each([PropertyType.pg, PropertyType.hotel])('allows %s submission with food amenities without FSSAI', async (propertyType) => {
      repo.findById.mockResolvedValue(
        buildProperty({
          draftData: fullDraftData({
            step1: { ...step1Hourly, propertyType, bookingPolicy: propertyType === PropertyType.pg ? BookingPolicy.fullday : BookingPolicy.hourly },
            step3: { ...step3Hourly, rooms: step3Hourly.rooms.map(room => ({ ...room, fulldayRate: 2500 })), amenities: ['restaurant'] /* day price ≥ 4× hourly */ },
          }),
        }),
      );
      compliance.getSummary.mockResolvedValue(complianceSummary);

      repo.generateSubmissionRef.mockResolvedValue('PPH-2026-00002');
      repo.update.mockResolvedValue(buildProperty({ status: PropertyStatus.pending_review }));
      await expect(service.submit('prop-1')).resolves.toMatchObject({
        status: PropertyStatus.pending_review,
      });
    });

    it('allows a partnership with no GSTIN when its entity documents are supplied', async () => {
      repo.findById.mockResolvedValue(
        buildProperty({
          draftData: fullDraftData({
            step1: { ...step1Hourly, businessEntity: BusinessEntity.partnership },
          }),
        }),
      );
      // GSTIN is optional; the partnership deed remains mandatory.
      compliance.getSummary.mockResolvedValue({
        ...complianceSummary,
        gstinMasked: null,
        documents: [
          ...complianceSummary.documents,
          { type: DocumentType.partnership_deed, status: DocumentStatus.pending, expiresAt: null },
        ],
      });

      repo.generateSubmissionRef.mockResolvedValue('PPH-2026-00002');
      repo.update.mockResolvedValue(buildProperty({ status: PropertyStatus.pending_review }));
      await expect(service.submit('prop-1')).resolves.toMatchObject({
        status: PropertyStatus.pending_review,
      });
    });

    it('allows an individual entity with no GSTIN on file', async () => {
      jest.useFakeTimers().setSystemTime(now);
      repo.findById.mockResolvedValue(
        buildProperty({ draftData: fullDraftData(), draftStep: 5 }),
      );
      compliance.getSummary.mockResolvedValue({ ...complianceSummary, gstinMasked: null });
      repo.generateSubmissionRef.mockResolvedValue('PPH-2026-00002');
      repo.update.mockResolvedValue(
        buildProperty({ status: PropertyStatus.pending_review, bookingPolicy: BookingPolicy.hourly }),
      );

      await expect(service.submit('prop-1')).resolves.toMatchObject({
        status: PropertyStatus.pending_review,
      });
      jest.useRealTimers();
    });

    it('rejects an llp entity missing its entity documents', async () => {
      repo.findById.mockResolvedValue(
        buildProperty({
          draftData: fullDraftData({
            step1: { ...step1Hourly, businessEntity: BusinessEntity.llp },
          }),
        }),
      );
      // GSTIN present so only the entity-document errors surface.
      compliance.getSummary.mockResolvedValue(complianceSummary);

      await expect(service.submit('prop-1')).rejects.toMatchObject({
        response: expect.objectContaining({
          step: 5,
          errors: expect.arrayContaining([
            expect.objectContaining({
              constraints: ['LLP agreement is required for llp entities'],
            }),
            expect.objectContaining({
              constraints: ['Certificate of incorporation is required for llp entities'],
            }),
          ]),
        }),
      });
    });

    it('materializes dormitory specifications and rejects capacity exceeding the bed count', async () => {
      const dormitory = {
        roomName: 'D-101', totalBeds: 24, bedLength: 200, bedWidth: 90,
        accommodationAllowedFor: 'Mixed-gender dormitory', category: 'Bunk-bed room',
        bedType: 'Single bunk', bedAllocation: 'Any available bed',
        sleepingArrangement: 'Shared room', attachedBathroom: 'No', bathroomType: 'Common',
        lockerAvailability: 'Individual locker', mattressType: 'Standard',
        chargingPoint: 'Each bed', readingLight: 'Shared', privacyScreen: 'Yes',
        linenProvided: ['Bedsheet', 'Pillow'],
      };
      const room = { type: RoomTypeCategory.dorm, count: 1, hourlyRate: 500, maxOccupancy: 24, dormitory };
      repo.findById.mockResolvedValue(buildProperty({ draftData: fullDraftData({
        step1: { ...step1Hourly, propertyType: PropertyType.dormitory },
        step3: { ...step3Hourly, rooms: [room] },
      }), draftStep: 5 }));
      compliance.getSummary.mockResolvedValue(complianceSummary);
      repo.generateSubmissionRef.mockResolvedValue('PPH-2026-00001');
      repo.update.mockResolvedValue(buildProperty({ status: PropertyStatus.pending_review }));
      await service.submit('prop-1');
      expect(repo.replaceRoomTypes).toHaveBeenCalledWith('prop-1', [expect.objectContaining({ dormitory, maxOccupancy: 24 })]);
      repo.findById.mockResolvedValue(buildProperty({ draftData: fullDraftData({
        step1: { ...step1Hourly, propertyType: PropertyType.dormitory },
        step3: { ...step3Hourly, rooms: [{ ...room, maxOccupancy: 25 }] },
      }), draftStep: 5 }));
      await expect(service.submit('prop-1')).rejects.toMatchObject({ response: {
        step: 3, errors: expect.arrayContaining([expect.objectContaining({ field: 'rooms[0].maxOccupancy' })]),
      } });
    });

    it.each(['other', 'hotel'] as const)('keeps legacy %s submissions working without new accommodation details', async (propertyType) => {
      repo.findById.mockResolvedValue(buildProperty({ draftData: fullDraftData({
        step1: { ...step1Hourly, propertyType },
        step3: { ...step3Hourly, rooms: [{ type: RoomTypeCategory.dorm, count: 1, hourlyRate: 500, maxOccupancy: 2 }] },
      }), draftStep: 5 }));
      compliance.getSummary.mockResolvedValue(complianceSummary);
      repo.generateSubmissionRef.mockResolvedValue('PPH-2026-00001');
      repo.update.mockResolvedValue(buildProperty({ status: PropertyStatus.pending_review }));
      await expect(service.submit('prop-1')).resolves.toMatchObject({ status: PropertyStatus.pending_review });
    });

    it('requires the reception mobile on submission for every service category', async () => {
      compliance.getSummary.mockResolvedValue(complianceSummary);
      for (const propertyType of Object.values(PropertyType)) {
        repo.findById.mockResolvedValue(buildProperty({ draftData: fullDraftData({ step1: { ...step1Hourly, propertyType, bookingPolicy: propertyType === 'pg' ? 'fullday' : 'hourly', receptionMobile: undefined } }), draftStep: 5 }));
        await expect(service.submit('prop-1')).rejects.toMatchObject({ response: { step: 1, errors: [expect.objectContaining({ field: 'receptionMobile' })] } });
      }
    });

    it('requires specifications for the new Dormitories service', async () => {
      repo.findById.mockResolvedValue(buildProperty({ draftData: fullDraftData({
        step1: { ...step1Hourly, propertyType: PropertyType.dormitory },
        step3: { ...step3Hourly, rooms: [{ type: RoomTypeCategory.dorm, count: 1, hourlyRate: 500, maxOccupancy: 2 }] },
      }), draftStep: 5 }));
      compliance.getSummary.mockResolvedValue(complianceSummary);
      await expect(service.submit('prop-1')).rejects.toMatchObject({ response: { step: 3 } });
    });

    it('materializes Others facilities on submission', async () => {
      const otherAccommodation = { type: 'container_home', numberOfBeds: 2, ...Object.fromEntries([
        'windows', 'bathroom', 'roofInstallation', 'rainWaterProtection', 'sunRoof',
        'electricity', 'familiesAllowed', 'groupPartiesAllowed', 'soloAccommodationAllowed',
        'childrenBeds', 'hotWater', 'accommodationService', 'lockDoor', 'privacyProtection',
        'pillowBlanket', 'luggageStorage', 'housekeeping', 'chargingSockets',
      ].map((key) => [key, 'no'])) };
      repo.findById.mockResolvedValue(buildProperty({ draftData: fullDraftData({ step1: { ...step1Hourly, propertyType: PropertyType.other, otherAccommodation } }), draftStep: 5 }));
      compliance.getSummary.mockResolvedValue(complianceSummary);
      repo.generateSubmissionRef.mockResolvedValue('PPH-2026-00001');
      repo.update.mockResolvedValue(buildProperty({ status: PropertyStatus.pending_review }));
      await service.submit('prop-1');
      expect(repo.update).toHaveBeenCalledWith('prop-1', expect.objectContaining({ propertyType: PropertyType.other, otherAccommodation }));
    });

    it('materializes room types/photos, marks the property pending_review, and emits the event', async () => {
      jest.useFakeTimers().setSystemTime(now);
      const property = buildProperty({ draftData: fullDraftData(), draftStep: 5 });
      repo.findById.mockResolvedValue(property);
      compliance.getSummary.mockResolvedValue(complianceSummary);
      repo.generateSubmissionRef.mockResolvedValue('PPH-2026-00001');
      repo.update.mockResolvedValue(
        buildProperty({
          status: PropertyStatus.pending_review,
          submissionRef: 'PPH-2026-00001',
          submittedAt: now,
          bookingPolicy: BookingPolicy.hourly,
        }),
      );

      const result = await service.submit('prop-1');

      expect(repo.update).toHaveBeenCalledWith(
        'prop-1',
        expect.objectContaining({
          status: PropertyStatus.pending_review,
          submissionRef: 'PPH-2026-00001',
          draftStep: null,
          name: step1Hourly.propertyName,
          receptionMobile: step1Hourly.receptionMobile,
          receptionLandline: null,
          businessEntity: BusinessEntity.individual,
          minBookingHours: 2,
          defaultCheckinTime: '12:00',
          defaultCheckoutTime: '11:00',
        }),
      );
      expect(repo.replaceRoomTypes).toHaveBeenCalledWith('prop-1', [
        {
          type: RoomTypeCategory.ac,
          count: 2,
          hourlyRatePaise: 50000,
          fulldayRatePaise: null,
          maxOccupancy: 2,
          dormitory: expect.anything(),
        },
      ]);
      expect(repo.replacePhotos).toHaveBeenCalledWith('prop-1', [
        { category: 'exterior', url: 'https://example.com/1.jpg', isPrimary: false, sortOrder: 0 },
      ]);
      expect(events.emit).toHaveBeenCalledWith(DOMAIN_EVENTS.HOTEL_ONBOARDING_SUBMITTED, {
        hotelId: 'prop-1',
        ownerId: 'owner-1',
        bookingMode: 'hourly',
        submissionRef: 'PPH-2026-00001',
      });
      expect(result).toEqual({
        propertyId: 'prop-1',
        status: PropertyStatus.pending_review,
        submissionRef: 'PPH-2026-00001',
        submittedAt: now,
      });
      jest.useRealTimers();
    });
  });

  describe('revise', () => {
    it('rejects properties that are not needs_revision', async () => {
      repo.findById.mockResolvedValue(buildProperty({ status: PropertyStatus.draft }));
      await expect(service.revise('prop-1')).rejects.toThrow(ConflictException);
    });

    it('resubmits without generating a new submissionRef or touching revisionCount', async () => {
      const property = buildProperty({
        status: PropertyStatus.needs_revision,
        submissionRef: 'PPH-2026-00001',
        revisionCount: 1,
        draftData: fullDraftData(),
      });
      repo.findById.mockResolvedValue(property);
      compliance.getSummary.mockResolvedValue(complianceSummary);
      repo.update.mockResolvedValue(
        buildProperty({
          status: PropertyStatus.pending_review,
          submissionRef: 'PPH-2026-00001',
          submittedAt: now,
          revisionCount: 1,
          bookingPolicy: BookingPolicy.hourly,
        }),
      );

      const result = await service.revise('prop-1');

      expect(repo.generateSubmissionRef).not.toHaveBeenCalled();
      expect(repo.update).toHaveBeenCalledWith(
        'prop-1',
        expect.objectContaining({ status: PropertyStatus.pending_review, draftStep: null }),
      );
      expect(repo.update.mock.calls[0][1]).not.toHaveProperty('submissionRef');
      expect(repo.update.mock.calls[0][1]).not.toHaveProperty('revisionCount');
      expect(events.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.HOTEL_ONBOARDING_SUBMITTED,
        expect.objectContaining({ submissionRef: 'PPH-2026-00001' }),
      );
      expect(result.submissionRef).toBe('PPH-2026-00001');
    });
  });

  describe('getStatus', () => {
    it('returns a pending timeline for a draft that has not been submitted', async () => {
      repo.findById.mockResolvedValue(buildProperty());

      const result = await service.getStatus('prop-1');

      expect(result.timeline).toEqual([
        { label: 'Submitted', status: 'pending', at: null },
        { label: 'Under Review', status: 'pending', at: null },
        { label: 'Decision', status: 'pending', at: null },
        { label: 'Live', status: 'pending', at: null },
      ]);
    });

    it('marks the review step current while pending_review', async () => {
      repo.findById.mockResolvedValue(
        buildProperty({ status: PropertyStatus.pending_review, submittedAt: now, submissionRef: 'PPH-2026-00001' }),
      );

      const result = await service.getStatus('prop-1');

      expect(result.timeline[0]).toEqual({ label: 'Submitted', status: 'done', at: now });
      expect(result.timeline[1]).toEqual({ label: 'Under Review', status: 'current', at: now });
      expect(result.timeline[2].status).toBe('pending');
      expect(result.timeline[3].status).toBe('pending');
    });

    it('marks Decision and Live done once approved and active', async () => {
      repo.findById.mockResolvedValue(
        buildProperty({
          status: PropertyStatus.approved,
          submittedAt: now,
          submissionRef: 'PPH-2026-00001',
          isActive: true,
        }),
      );

      const result = await service.getStatus('prop-1');

      expect(result.timeline[1]).toEqual({ label: 'Under Review', status: 'done', at: now });
      expect(result.timeline[2]).toEqual({ label: 'Decision', status: 'done', at: now });
      expect(result.timeline[3]).toEqual({ label: 'Live', status: 'done', at: now });
    });
  });
  describe('step 3 rate rules (M11)', () => {
    it('rejects a counted room whose full-day price is under 4× the hourly rate', async () => {
      repo.findById.mockResolvedValue(buildProperty());
      await expect(
        service.saveStep('prop-1', 3, {
          ...step3Hourly,
          rooms: [{ type: RoomTypeCategory.ac, count: 2, hourlyRate: 500, fulldayRate: 1500, maxOccupancy: 2 }],
        }),
      ).rejects.toMatchObject({
        response: { step: 3, errors: [expect.objectContaining({ field: 'rooms[0]' })] },
      });
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('rejects an hourly rate outside ₹100–₹5,000 at submit', async () => {
      repo.findById.mockResolvedValue(
        buildProperty({
          draftData: fullDraftData({
            step3: { ...step3Hourly, rooms: [{ type: RoomTypeCategory.ac, count: 1, hourlyRate: 6000 }] },
          }) as never,
        }),
      );
      compliance.getSummary.mockResolvedValue(complianceSummary);
      await expect(service.submit('prop-1')).rejects.toMatchObject({ response: { step: 3 } });
    });
  });

  describe('owner settings (M11)', () => {
    it('returns the desk and house settings', async () => {
      repo.findById.mockResolvedValue(buildProperty({ nightDesk: true, cleaningBufferMinutes: 15 }));
      const view = await service.getSettings('prop-1');
      expect(view).toMatchObject({
        cleaningBufferMinutes: 15,
        checkinFrom: '06:00',
        checkinTo: '22:00',
        nightDesk: true,
        requireGuestId: true,
        managersSeeRevenue: false,
        minGuestAge: 18,
        whatsappAlerts: true,
      });
    });

    it('saves only the fields sent', async () => {
      repo.findById.mockResolvedValue(buildProperty());
      repo.update.mockResolvedValue(buildProperty({ cleaningBufferMinutes: 45, nightDesk: true }));
      const view = await service.updateSettings('prop-1', { cleaningBufferMinutes: 45, nightDesk: true, minBookingHours: 1 });
      expect(repo.update).toHaveBeenCalledWith('prop-1', { cleaningBufferMinutes: 45, nightDesk: true, minBookingHours: 1 });
      expect(view.cleaningBufferMinutes).toBe(45);
    });

    it('rejects a check-in window that starts and ends at the same time', async () => {
      repo.findById.mockResolvedValue(buildProperty());
      await expect(service.updateSettings('prop-1', { checkinTo: '06:00' })).rejects.toThrow(BadRequestException);
      expect(repo.update).not.toHaveBeenCalled();
    });
  });

  describe('updateRoom (M11 rate rules and room-count guard)', () => {
    const room = {
      id: 'room-1',
      propertyId: 'prop-1',
      type: RoomTypeCategory.ac,
      count: 3,
      hourlyRatePaise: 50000,
      fulldayRatePaise: 300000,
      outOfOrderCount: 0,
      isPaused: false,
    };

    beforeEach(() => {
      repo.findById.mockResolvedValue(buildProperty({ status: PropertyStatus.approved }));
      repo.findRoomType.mockResolvedValue(room);
    });

    it('rejects a new hourly rate that breaks the 4× rule with the saved day price', async () => {
      await expect(service.updateRoom('prop-1', 'room-1', { hourlyRate: 1000 })).rejects.toThrow(BadRequestException);
      expect(repo.updateRoomTypeGuarded).not.toHaveBeenCalled();
    });

    it('rejects an hourly rate above ₹5,000', async () => {
      await expect(
        service.updateRoom('prop-1', 'room-1', { hourlyRate: 5001, fulldayRate: 30000 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('saves valid rates in paise', async () => {
      repo.updateRoomTypeGuarded.mockResolvedValue({ kind: 'updated', room });
      await service.updateRoom('prop-1', 'room-1', { hourlyRate: 600, fulldayRate: 2400 });
      expect(repo.updateRoomTypeGuarded).toHaveBeenCalledWith(
        'room-1',
        'prop-1',
        { hourlyRatePaise: 60000, fulldayRatePaise: 240000 },
        undefined,
        expect.any(Date),
        expect.any(Function),
      );
    });

    it('does not re-check rates when only the count changes', async () => {
      repo.updateRoomTypeGuarded.mockResolvedValue({ kind: 'updated', room });
      await service.updateRoom('prop-1', 'room-1', { count: 4 });
      expect(repo.getRoomRateRules).not.toHaveBeenCalled();
    });

    it('refuses to lower the count below the peak of future bookings and lists the clashes', async () => {
      const clashRow = {
        bookingRef: 'PPH-B-1',
        checkInAt: new Date('2027-01-01T08:00:00.000Z'),
        checkOutAt: new Date('2027-01-01T10:00:00.000Z'),
        blockedUntil: new Date('2027-01-01T10:30:00.000Z'),
      };
      repo.updateRoomTypeGuarded.mockResolvedValue({ kind: 'clash', peak: 2, rows: [clashRow] });

      await expect(service.updateRoom('prop-1', 'room-1', { count: 1 })).rejects.toMatchObject({
        response: {
          peak: 2,
          clashes: [{ bookingRef: 'PPH-B-1', checkInAt: clashRow.checkInAt, checkOutAt: clashRow.checkOutAt }],
        },
      });
    });

    it('passes a guard that finds the clashing stays', async () => {
      repo.updateRoomTypeGuarded.mockResolvedValue({ kind: 'updated', room });
      await service.updateRoom('prop-1', 'room-1', { count: 1 });
      const guard = repo.updateRoomTypeGuarded.mock.calls[0][5];
      const future = (from: string, to: string, ref: string) => ({
        bookingRef: ref,
        checkInAt: new Date(`2099-01-01T${from}:00.000Z`),
        checkOutAt: new Date(`2099-01-01T${to}:00.000Z`),
        blockedUntil: new Date(`2099-01-01T${to}:00.000Z`),
      });
      expect(guard([future('08:00', '10:00', 'A'), future('12:00', '14:00', 'B')], 1)).toBeNull();
      expect(guard([future('08:00', '10:00', 'A'), future('09:00', '11:00', 'B')], 1)).toMatchObject({ peak: 2 });
    });

    it('409s when the count would drop below the out-of-order rooms', async () => {
      repo.updateRoomTypeGuarded.mockResolvedValue({ kind: 'below_out_of_order', outOfOrderCount: 2 });
      await expect(service.updateRoom('prop-1', 'room-1', { count: 1 })).rejects.toThrow(ConflictException);
    });

    it('404s for a room of another property', async () => {
      repo.updateRoomTypeGuarded.mockResolvedValue({ kind: 'not_found' });
      await expect(service.updateRoom('prop-1', 'room-x', { count: 1 })).rejects.toThrow(NotFoundException);
    });
  });
});
