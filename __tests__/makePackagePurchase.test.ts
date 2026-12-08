let mockPlatformOS: 'web' | 'ios' | 'android' = 'web'
const mockRandomUUID = jest.fn(() => 'attempt-web-uuid')
const mockGetCurrentUser = jest.fn()
const mockUpsertCheckoutAttempt = jest.fn()
const mockPublish = jest.fn()
const mockClose = jest.fn()
const mockLogEvent = jest.fn()
const mockCreateCheckoutChannel = jest.fn(() => ({
  publish: mockPublish,
  subscribe: jest.fn(),
  close: mockClose,
}))

jest.mock('react-native', () => {
  return {
    Platform: {
      get OS() {
        return mockPlatformOS
      },
    },
    Linking: {
      openURL: jest.fn(),
    },
  }
})

jest.mock('~/config/constants', () => ({
  stripeMonthly20PriceId: 'price_monthly_20',
  stripeMonthly50PriceId: 'price_monthly_50',
  stripeCreditPackPriceId: 'price_credit_pack',
  stripeMonthly10PriceId: 'price_monthly_10',
  stripeStarterPackPriceId: 'price_starter_pack',
  REVENUECAT_PRODUCTS: {
    get MONTHLY_10() {
      return mockPlatformOS === 'android'
        ? 'monthly_10_subscription:monthly-usd-10'
        : 'monthly_10_subscription'
    },
    STARTER_PACK: 'power_starter_4000',
    get MONTHLY_20() {
      return mockPlatformOS === 'android'
        ? 'monthly_20_subscription:monthly-usd-20'
        : 'monthly_20_subscription'
    },
    get CREDIT_PACK() {
      return mockPlatformOS === 'ios' ? 'credit_100' : 'credit_pack_100'
    },
  },
}))

jest.mock('~/config/firebaseConfig', () => ({
  purchasePackageStripe: jest.fn(),
  getCurrentUser: () => mockGetCurrentUser(),
}))

jest.mock('~/config/revenueCatConfig', () => ({
  purchaseProduct: jest.fn(),
}))

jest.mock('~/utilities/checkoutStateStore', () => ({
  CHECKOUT_SCHEMA_VERSION: 1,
  upsertCheckoutAttempt: mockUpsertCheckoutAttempt,
}))

jest.mock('~/utilities/checkoutChannel', () => ({
  createCheckoutChannel: mockCreateCheckoutChannel,
}))

jest.mock('~/services/analyticsService', () => ({
  logEvent: (...args: unknown[]) => mockLogEvent(...args),
}))

jest.mock('expo-crypto', () => ({
  randomUUID: () => mockRandomUUID(),
}))

type PlatformOS = 'web' | 'ios' | 'android'

function createHarness(platform: PlatformOS = 'web') {
  jest.resetModules()
  mockPlatformOS = platform

  const { Linking } = require('react-native')
  const { makePackagePurchase } = require('~/utilities/makePackagePurchase')
  const { purchasePackageStripe } = require('~/config/firebaseConfig')
  const { purchaseProduct } = require('~/config/revenueCatConfig')

  const purchasePackageStripeMock = purchasePackageStripe as jest.Mock
  const purchaseProductMock = purchaseProduct as jest.Mock
  const openURLMock = Linking.openURL as jest.Mock

  purchasePackageStripeMock.mockResolvedValue({ data: 'https://checkout.stripe.test/session_1' })
  purchaseProductMock.mockResolvedValue({ entitlements: {} })

  return {
    makePackagePurchase,
    purchasePackageStripeMock,
    purchaseProductMock,
    openURLMock,
  }
}

describe('makePackagePurchase', () => {
  beforeEach(() => {
    jest.resetModules()
    jest.clearAllMocks()
    mockPlatformOS = 'web'
    mockRandomUUID.mockReset()
    mockRandomUUID.mockReturnValue('attempt-web-uuid')
    mockGetCurrentUser.mockReturnValue({ uid: 'user-1' })
    mockCreateCheckoutChannel.mockReturnValue({
      publish: mockPublish,
      subscribe: jest.fn(),
      close: mockClose,
    })
    mockUpsertCheckoutAttempt.mockImplementation((_uid: string, incoming: unknown) => ({
      applied: true,
      record: incoming,
    }))
  })

  function withMockWindowLocation<T>(
    callback: (location: { href: string }) => Promise<T>,
  ): Promise<T> {
    const originalWindow = globalThis.window
    const mockLocation = { href: '' }
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { location: mockLocation } as unknown as Window,
    })

    return callback(mockLocation).finally(() => {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: originalWindow,
      })
    })
  }

  it('uses credit-pack Stripe price on web payg purchase', async () => {
    await withMockWindowLocation(async (location) => {
      const { makePackagePurchase, purchasePackageStripeMock, purchaseProductMock, openURLMock } =
        createHarness('web')

      await makePackagePurchase('payg')

      expect(mockRandomUUID).toHaveBeenCalledTimes(1)
      expect(purchasePackageStripeMock).toHaveBeenCalledWith({
        priceId: 'price_credit_pack',
        attemptId: 'attempt-web-uuid',
      })
      expect(location.href).toBe('https://checkout.stripe.test/session_1')
      expect(openURLMock).not.toHaveBeenCalled()
      expect(purchaseProductMock).not.toHaveBeenCalled()
    })
  })

  it('persists and publishes a pending checkout attempt before redirect on web', async () => {
    const sequence: string[] = []

    mockUpsertCheckoutAttempt.mockImplementation((_uid: string, incoming: unknown) => {
      sequence.push('persist')
      return {
        applied: true,
        record: incoming,
      }
    })
    mockPublish.mockImplementation(() => {
      sequence.push('publish')
    })

    await withMockWindowLocation(async (location) => {
      const { makePackagePurchase, purchasePackageStripeMock, purchaseProductMock, openURLMock } =
        createHarness('web')

      let redirectedHref = ''
      Object.defineProperty(location, 'href', {
        configurable: true,
        get: () => redirectedHref,
        set: (value: string) => {
          sequence.push('redirect')
          redirectedHref = value
        },
      })

      await makePackagePurchase('payg')

      expect(purchasePackageStripeMock).toHaveBeenCalledWith({
        priceId: 'price_credit_pack',
        attemptId: 'attempt-web-uuid',
      })
      expect(mockCreateCheckoutChannel).toHaveBeenCalledWith({ uid: 'user-1' })
      expect(mockCreateCheckoutChannel).toHaveBeenCalledTimes(1)
      expect(mockUpsertCheckoutAttempt).toHaveBeenCalledTimes(1)
      expect(mockPublish).toHaveBeenCalledTimes(1)
      expect(mockClose).toHaveBeenCalledTimes(1)
      expect(sequence).toEqual(['persist', 'publish', 'redirect'])

      expect(mockUpsertCheckoutAttempt).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          attemptId: 'attempt-web-uuid',
          productType: 'payg',
          status: 'pending',
          sourceTabId: expect.any(String),
          schemaVersion: 1,
        }),
      )

      const persistedRecord = mockUpsertCheckoutAttempt.mock.calls[0][1]

      expect(persistedRecord).toEqual(
        expect.objectContaining({
          at: expect.any(String),
        }),
      )
      expect(Number.isFinite(Date.parse((persistedRecord as { at: string }).at))).toBe(true)

      expect(mockPublish).toHaveBeenCalledWith({
        type: 'CHECKOUT_STARTED',
        payload: persistedRecord,
      })
      expect(redirectedHref).toBe('https://checkout.stripe.test/session_1')
      expect(openURLMock).not.toHaveBeenCalled()
      expect(purchaseProductMock).not.toHaveBeenCalled()
    })
  })

  it('uses monthly Stripe price on web subscription purchase', async () => {
    await withMockWindowLocation(async (location) => {
      const { makePackagePurchase, purchasePackageStripeMock, purchaseProductMock, openURLMock } =
        createHarness('web')

      await makePackagePurchase('monthly_20')

      expect(purchasePackageStripeMock).toHaveBeenCalledWith({
        priceId: 'price_monthly_20',
        attemptId: 'attempt-web-uuid',
      })
      expect(location.href).toBe('https://checkout.stripe.test/session_1')
      expect(openURLMock).not.toHaveBeenCalled()
      expect(purchaseProductMock).not.toHaveBeenCalled()
    })
  })

  it('redirects on web without persisting when uid is unavailable', async () => {
    mockGetCurrentUser.mockReturnValue(null)

    await withMockWindowLocation(async (location) => {
      const { makePackagePurchase, purchasePackageStripeMock, purchaseProductMock, openURLMock } =
        createHarness('web')

      await expect(makePackagePurchase('monthly_20')).resolves.toBeUndefined()

      expect(purchasePackageStripeMock).toHaveBeenCalledWith({
        priceId: 'price_monthly_20',
        attemptId: 'attempt-web-uuid',
      })
      expect(mockUpsertCheckoutAttempt).not.toHaveBeenCalled()
      expect(mockCreateCheckoutChannel).not.toHaveBeenCalled()
      expect(mockPublish).not.toHaveBeenCalled()
      expect(mockClose).not.toHaveBeenCalled()
      expect(location.href).toBe('https://checkout.stripe.test/session_1')
      expect(openURLMock).not.toHaveBeenCalled()
      expect(purchaseProductMock).not.toHaveBeenCalled()
    })
  })

  it('throws when Stripe checkout URL is missing on web', async () => {
    await withMockWindowLocation(async () => {
      const { makePackagePurchase, purchasePackageStripeMock, openURLMock } = createHarness('web')
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
      try {
        purchasePackageStripeMock.mockResolvedValue({ data: '' })

        await expect(makePackagePurchase('payg')).rejects.toThrow(
          'No checkout URL returned from Stripe. Please try again.',
        )

        expect(openURLMock).not.toHaveBeenCalled()
      } finally {
        consoleErrorSpy.mockRestore()
      }
    })
  })

  it('uses RevenueCat on native', async () => {
    const { makePackagePurchase, purchasePackageStripeMock, purchaseProductMock, openURLMock } =
      createHarness('ios')

    await makePackagePurchase('payg')

    expect(purchaseProductMock).toHaveBeenCalledWith('credit_100')
    expect(purchasePackageStripeMock).not.toHaveBeenCalled()
    expect(openURLMock).not.toHaveBeenCalled()
  })

  it('uses Android RevenueCat product id on Android native', async () => {
    const { makePackagePurchase, purchasePackageStripeMock, purchaseProductMock, openURLMock } =
      createHarness('android')

    await makePackagePurchase('payg')

    expect(purchaseProductMock).toHaveBeenCalledWith('credit_pack_100')
    expect(purchasePackageStripeMock).not.toHaveBeenCalled()
    expect(openURLMock).not.toHaveBeenCalled()
  })

  it('handles null customer info from RevenueCat', async () => {
    const { makePackagePurchase, purchaseProductMock } = createHarness('ios')
    purchaseProductMock.mockResolvedValueOnce(null)

    const result = await makePackagePurchase('monthly_20')

    expect(result).toBeNull()
    expect(purchaseProductMock).toHaveBeenCalledWith('monthly_20_subscription')
  })

  it('rejects monthly_50 purchase while product is disabled', async () => {
    const { makePackagePurchase, purchaseProductMock } = createHarness('ios')
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await expect(makePackagePurchase('monthly_50')).rejects.toThrow(
        'monthly_50 purchase is disabled until RevenueCat product setup is complete.',
      )
      expect(purchaseProductMock).not.toHaveBeenCalled()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('keeps native Linking path untouched on iOS', async () => {
    const { makePackagePurchase, purchaseProductMock, purchasePackageStripeMock, openURLMock } =
      createHarness('ios')

    await makePackagePurchase('monthly_20')

    expect(purchaseProductMock).toHaveBeenCalledWith('monthly_20_subscription')
    expect(purchasePackageStripeMock).not.toHaveBeenCalled()
    expect(openURLMock).not.toHaveBeenCalled()
  })

  it('uses Android base plan product id for monthly_20 on Android', async () => {
    const { makePackagePurchase, purchaseProductMock, purchasePackageStripeMock, openURLMock } =
      createHarness('android')

    await makePackagePurchase('monthly_20')

    expect(purchaseProductMock).toHaveBeenCalledWith('monthly_20_subscription:monthly-usd-20')
    expect(purchasePackageStripeMock).not.toHaveBeenCalled()
    expect(openURLMock).not.toHaveBeenCalled()
  })

  describe('checkout funnel analytics', () => {
    it('logs begin_checkout with product and price before redirecting on web', async () => {
      await withMockWindowLocation(async () => {
        const { makePackagePurchase } = createHarness('web')

        await makePackagePurchase('payg')

        expect(mockLogEvent).toHaveBeenCalledTimes(1)
        expect(mockLogEvent).toHaveBeenCalledWith(
          'begin_checkout',
          expect.objectContaining({
            product_type: 'payg',
            platform: 'web',
            currency: 'USD',
            value: 10,
            items: [{ item_id: 'credit_pack', item_name: 'payg', price: 10, quantity: 1 }],
            attempt_id: 'attempt-web-uuid',
          }),
        )
      })
    })

    it('logs begin_checkout for the monthly subscription on native', async () => {
      const { makePackagePurchase } = createHarness('android')

      await makePackagePurchase('monthly_20')

      expect(mockLogEvent).toHaveBeenCalledWith(
        'begin_checkout',
        expect.objectContaining({ product_type: 'monthly_20', platform: 'android', value: 19.99 }),
      )
      expect(mockLogEvent).not.toHaveBeenCalledWith('checkout_cancelled', expect.anything())
    })

    it('logs checkout_cancelled when the native store sheet is dismissed', async () => {
      const { makePackagePurchase, purchaseProductMock } = createHarness('ios')
      purchaseProductMock.mockResolvedValueOnce(null)

      await makePackagePurchase('payg')

      expect(mockLogEvent.mock.calls.map((call) => call[0])).toEqual([
        'begin_checkout',
        'checkout_cancelled',
      ])
      // Same item_id RevenueCat reports on the server-side purchase event.
      expect(mockLogEvent.mock.calls[0][1].items[0].item_id).toBe('credit_100')
      expect(mockLogEvent).toHaveBeenLastCalledWith(
        'checkout_cancelled',
        expect.objectContaining({ product_type: 'payg', platform: 'ios' }),
      )
    })

    it('logs checkout_failed when the purchase throws', async () => {
      const { makePackagePurchase, purchaseProductMock } = createHarness('ios')
      purchaseProductMock.mockRejectedValueOnce(new Error('store unavailable'))
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await expect(makePackagePurchase('payg')).rejects.toThrow('store unavailable')
        expect(mockLogEvent).toHaveBeenLastCalledWith(
          'checkout_failed',
          expect.objectContaining({ product_type: 'payg', error_code: 'unknown' }),
        )
      } finally {
        consoleErrorSpy.mockRestore()
      }
    })

    it('logs checkout_failed with a code, never the raw message, when Stripe returns no URL', async () => {
      await withMockWindowLocation(async () => {
        const { makePackagePurchase, purchasePackageStripeMock } = createHarness('web')
        purchasePackageStripeMock.mockResolvedValue({ data: '' })
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
        try {
          await expect(makePackagePurchase('payg')).rejects.toThrow()
          const failed = mockLogEvent.mock.calls.find((c) => c[0] === 'checkout_failed')
          expect(failed?.[1]).toEqual(
            expect.objectContaining({
              error_code: 'no_checkout_url',
              attempt_id: 'attempt-web-uuid',
            }),
          )
          expect(failed?.[1]).not.toHaveProperty('error_message')
        } finally {
          consoleErrorSpy.mockRestore()
        }
      })
    })

    it('uses the Firebase error code when the checkout function rejects', async () => {
      await withMockWindowLocation(async () => {
        const { makePackagePurchase, purchasePackageStripeMock } = createHarness('web')
        purchasePackageStripeMock.mockRejectedValue(
          Object.assign(new Error('server said something specific'), {
            code: 'functions/already-exists',
          }),
        )
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
        try {
          await expect(makePackagePurchase('monthly_20')).rejects.toThrow()
          expect(mockLogEvent).toHaveBeenLastCalledWith(
            'checkout_failed',
            expect.objectContaining({ error_code: 'functions/already-exists' }),
          )
        } finally {
          consoleErrorSpy.mockRestore()
        }
      })
    })

    it('does not log funnel events for the disabled monthly_50 product', async () => {
      const { makePackagePurchase } = createHarness('ios')
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await expect(makePackagePurchase('monthly_50')).rejects.toThrow()
        expect(mockLogEvent).not.toHaveBeenCalled()
      } finally {
        consoleErrorSpy.mockRestore()
      }
    })
  })

  describe('new offers (Plus and starter pack)', () => {
    it('uses the starter Stripe price on web', async () => {
      await withMockWindowLocation(async () => {
        const { makePackagePurchase, purchasePackageStripeMock } = createHarness('web')
        await makePackagePurchase('starter')
        expect(purchasePackageStripeMock).toHaveBeenCalledWith({
          priceId: 'price_starter_pack',
          attemptId: 'attempt-web-uuid',
        })
      })
    })

    it('uses the Plus Stripe price on web', async () => {
      await withMockWindowLocation(async () => {
        const { makePackagePurchase, purchasePackageStripeMock } = createHarness('web')
        await makePackagePurchase('monthly_10')
        expect(purchasePackageStripeMock).toHaveBeenCalledWith({
          priceId: 'price_monthly_10',
          attemptId: 'attempt-web-uuid',
        })
      })
    })

    it('uses the Plus Android base plan and the shared starter product ID on native', async () => {
      const android = createHarness('android')
      await android.makePackagePurchase('monthly_10')
      expect(android.purchaseProductMock).toHaveBeenCalledWith(
        'monthly_10_subscription:monthly-usd-10',
      )
      const ios = createHarness('ios')
      await ios.makePackagePurchase('starter')
      expect(ios.purchaseProductMock).toHaveBeenCalledWith('power_starter_4000')
    })

    it('logs begin_checkout with the starter price', async () => {
      const { makePackagePurchase } = createHarness('ios')
      await makePackagePurchase('starter')
      expect(mockLogEvent).toHaveBeenCalledWith(
        'begin_checkout',
        expect.objectContaining({ product_type: 'starter', value: 4.99 }),
      )
    })
  })
})
