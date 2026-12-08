import React from 'react'
import { act, create } from 'react-test-renderer'
import { usePowerOffers, type PowerOffersState } from '~/hooks/usePowerOffers'

const mockPowerOffersFn = jest.fn()

jest.mock('~/config/firebaseConfig', () => ({
  powerOffersFn: (...args: unknown[]) => mockPowerOffersFn(...args),
}))

jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react')
  return {
    // Run like a mount effect: re-runs when the callback identity changes.
    useFocusEffect: (effect: () => void) => {
      React.useEffect(() => effect(), [effect])
    },
  }
})

function trial(claimableNow: boolean) {
  return { eligible: true, claimableNow, dayIndex: 0, daysRemaining: 10, claimAmount: 250 }
}

function response(claimableNow: boolean, claimed = false) {
  return {
    data: {
      claimed,
      claimedAmount: claimed ? 250 : 0,
      trial: trial(claimableNow),
      firstPurchaseBonus: { eligible: true, multiplier: 2 },
    },
  }
}

function Probe({ enabled, onValue }: { enabled: boolean; onValue: (v: PowerOffersState) => void }) {
  onValue(usePowerOffers({ enabled }))
  return null
}

function render(enabled: boolean) {
  const ref: { current: PowerOffersState | null } = { current: null }
  act(() => {
    create(<Probe enabled={enabled} onValue={(v) => (ref.current = v)} />)
  })
  return ref
}

beforeEach(() => mockPowerOffersFn.mockReset())

it('does not call the backend when disabled', () => {
  const ref = render(false)
  expect(mockPowerOffersFn).not.toHaveBeenCalled()
  expect(ref.current?.trial).toBeNull()
  expect(ref.current?.firstPurchaseBonus).toBeNull()
})

it('a slow status read cannot overwrite a newer claim result', async () => {
  let resolveStatus: (v: unknown) => void = () => {}
  mockPowerOffersFn.mockImplementationOnce(() => new Promise((r) => (resolveStatus = r)))
  mockPowerOffersFn.mockResolvedValueOnce(response(false, true))

  const ref = render(true)

  let amount = 0
  await act(async () => {
    amount = await ref.current!.claimDaily()
  })
  expect(amount).toBe(250)
  expect(ref.current?.trial?.claimableNow).toBe(false)

  await act(async () => {
    resolveStatus(response(true))
  })
  expect(ref.current?.trial?.claimableNow).toBe(false)
})

it('refresh re-reads status', async () => {
  mockPowerOffersFn.mockResolvedValueOnce(response(true))
  const ref = render(true)
  await act(async () => {})
  expect(ref.current?.trial?.claimableNow).toBe(true)

  mockPowerOffersFn.mockResolvedValueOnce(response(false))
  await act(async () => {
    await ref.current!.refresh()
  })
  expect(ref.current?.trial?.claimableNow).toBe(false)
  expect(mockPowerOffersFn).toHaveBeenCalledTimes(2)
})
