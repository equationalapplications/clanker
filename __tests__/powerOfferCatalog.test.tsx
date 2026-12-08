import React from 'react'
import { act, create } from 'react-test-renderer'
import {
  describeValue,
  getPowerOffers,
  hasWebPriceId,
  offerButtonLabel,
} from '~/config/powerOfferCatalog'
import { getPricingCopy } from '~/config/pricingCopy'
import DailyPowerClaim from '~/components/DailyPowerClaim'

jest.mock('react-native-paper', () => {
  const { Pressable, Text: RNText, View } = require('react-native')
  return {
    Card: Object.assign(({ children, ...p }: any) => <View {...p}>{children}</View>, {
      Content: ({ children }: any) => <View>{children}</View>,
    }),
    Text: ({ children }: any) => <RNText>{children}</RNText>,
    Button: ({ children, onPress, testID }: any) => (
      <Pressable testID={testID} onPress={onPress}>
        <RNText>{children}</RNText>
      </Pressable>
    ),
  }
})

describe('power offer catalog', () => {
  test('hides Plus and the starter pack until new offers are enabled', () => {
    const ids = getPowerOffers({ isPremium: false, newOffersEnabled: false }).map(
      (o) => o.productType,
    )
    expect(ids).toEqual(['payg', 'monthly_20'])
  })

  test('shows the full ladder when enabled, cheapest first', () => {
    const ids = getPowerOffers({ isPremium: false, newOffersEnabled: true }).map(
      (o) => o.productType,
    )
    expect(ids).toEqual(['starter', 'payg', 'monthly_10', 'monthly_20'])
  })

  test('subscribers see packs only', () => {
    const offers = getPowerOffers({ isPremium: true, newOffersEnabled: true })
    expect(offers.every((o) => o.kind === 'pack')).toBe(true)
  })

  test('value lines use 100 Power per reply and 200 Power per voice minute', () => {
    expect(describeValue(40000)).toBe('Up to 400 replies or 200 voice minutes')
    expect(describeValue(4000)).toBe('Up to 40 replies or 20 voice minutes')
  })

  test('Pro label states the monthly Power and is marked best value', () => {
    const pro = getPowerOffers({ isPremium: false, newOffersEnabled: true }).find(
      (o) => o.productType === 'monthly_20',
    )!
    expect(offerButtonLabel(pro)).toMatch(/^Pro · 40,000 Power \/ month · \$/)
    expect(pro.highlight).toBe('Best value')
  })

  test('keeps the current Pro amount until new offers are enabled', () => {
    const pro = getPowerOffers({ isPremium: false, newOffersEnabled: false }).find(
      (o) => o.productType === 'monthly_20',
    )!
    expect(pro.power).toBe(30000)
  })

  test('treats placeholder Stripe price IDs as unset', () => {
    const ids = {
      starter: 'price_TODO_starter_pack',
      payg: 'price_live_pack',
      monthly_10: '',
      monthly_20: 'price_live_pro',
    }
    expect(hasWebPriceId('starter', ids)).toBe(false)
    expect(hasWebPriceId('monthly_10', ids)).toBe(false)
    expect(hasWebPriceId('payg', ids)).toBe(true)
  })
})

describe('pricing copy', () => {
  test('switches every customer-facing number together', () => {
    expect(getPricingCopy(false)).toMatchObject({
      proPower: 30000,
      packValidity: '31 days',
      signupPower: 5000,
      showTrialAndBonus: false,
    })
    expect(getPricingCopy(true)).toMatchObject({
      proPower: 40000,
      packValidity: '12 months',
      signupPower: 2500,
      showTrialAndBonus: true,
    })
  })
})

describe('DailyPowerClaim', () => {
  const trial = {
    eligible: true,
    claimableNow: true,
    dayIndex: 2,
    daysRemaining: 8,
    claimAmount: 250,
  }

  test('renders nothing outside the trial window', async () => {
    let tree: ReturnType<typeof create> | undefined
    await act(async () => {
      tree = create(
        <DailyPowerClaim
          trial={{ ...trial, eligible: false, dayIndex: null }}
          isClaiming={false}
          onClaim={jest.fn()}
        />,
      )
    })
    expect(tree!.toJSON()).toBeNull()
  })

  test('claims when the button is pressed', async () => {
    const onClaim = jest.fn()
    let tree: ReturnType<typeof create> | undefined
    await act(async () => {
      tree = create(<DailyPowerClaim trial={trial} isClaiming={false} onClaim={onClaim} />)
    })
    const button = tree!.root.findByProps({ testID: 'daily-power-claim-button' })
    await act(async () => {
      button.props.onPress()
    })
    expect(onClaim).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(tree!.toJSON())).toContain('day 3 of 10')
  })

  test('shows a come-back message once claimed today', async () => {
    let tree: ReturnType<typeof create> | undefined
    await act(async () => {
      tree = create(
        <DailyPowerClaim
          trial={{ ...trial, claimableNow: false }}
          isClaiming={false}
          onClaim={jest.fn()}
        />,
      )
    })
    expect(tree!.root.findAllByProps({ testID: 'daily-power-claim-button' })).toHaveLength(0)
    expect(JSON.stringify(tree!.toJSON())).toContain('Come back tomorrow')
  })
})
