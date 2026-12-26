// 날짜 표시·연도 분류 유틸 단위 테스트 — 서버(UTC)와 한국 시간의 연말 경계 확인
import { describe, it, expect } from 'vitest'
import { formatYMD, getYearCategories } from './date'

describe('getYearCategories', () => {
  it('한국 시간 12월 31일 23:59까지는 그해가 첫 항목이다', () => {
    expect(getYearCategories(new Date('2026-12-31T14:59:00Z'))).toEqual([
      '2026년도', '2025년도', '2024년도', '2023년도', '2022년도',
    ])
  })

  it('한국 시간 1월 1일 0시부터 새해가 추가된다', () => {
    expect(getYearCategories(new Date('2026-12-31T15:00:00Z'))).toEqual([
      '2027년도', '2026년도', '2025년도', '2024년도', '2023년도', '2022년도',
    ])
  })
})

describe('formatYMD', () => {
  it('한국 시간 기준 날짜를 연도까지 표시한다', () => {
    expect(formatYMD('2026-12-31T14:59:00Z')).toBe('2026.12.31')
    expect(formatYMD('2026-12-31T15:00:00Z')).toBe('2027.01.01')
  })
})
