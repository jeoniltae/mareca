// sanitizeContent가 위험한 HTML은 지우고 에디터 서식은 유지하는지 확인하는 테스트
import { describe, it, expect } from 'vitest'
import { sanitizeContent } from './sanitize-content'

describe('sanitizeContent — 제거', () => {
  it.each([
    ['script', '<script>alert(1)</script>'],
    ['이벤트 속성', '<img src="x" onerror="alert(1)">'],
    ['javascript: 링크', '<a href="javascript:alert(1)">x</a>'],
    ['공백으로 위장한 javascript: 링크', '<a href="java\nscript:alert(1)">x</a>'],
    ['엔티티로 위장한 javascript: 링크', '<a href="&#106;avascript:alert(1)">x</a>'],
    ['iframe', '<iframe src="https://evil.example" srcdoc="<script>alert(1)</script>"></iframe>'],
    ['svg', '<svg onload="alert(1)"><script>alert(1)</script></svg>'],
    ['data: 이미지', '<img src="data:image/svg+xml,<svg onload=alert(1)>">'],
    ['form', '<form action="https://evil.example"><input name="pw"><button>확인</button></form>'],
    ['style 태그', '<style>body{display:none}</style>'],
  ])('%s', (_name, html) => {
    expect(sanitizeContent(html)).not.toMatch(
      /alert|javascript:|onerror|onload|<(script|iframe|svg|form|input|button|style)|data:|display/i,
    )
  })

  it('화면을 덮는 class와 style을 지운다', () => {
    const html = '<div class="fixed inset-0" style="position:fixed;top:0">x</div><a class="fixed underline" href="/a">y</a>'
    expect(sanitizeContent(html)).toBe('<div>x</div><a class="underline" href="/a">y</a>')
  })
})

describe('sanitizeContent — 유지', () => {
  it.each([
    '<h2 style="text-align:center">제목</h2>',
    '<p><span style="color:rgb(239, 68, 68)">빨강</span> <mark>강조</mark> <u>밑줄</u> <s>취소</s></p>',
    '<img class="max-w-full rounded-lg my-2" src="https://s.co/1.webp" />',
    '<a target="_blank" rel="noopener noreferrer nofollow" class="text-sky-600 underline" href="https://a.co/?a=1&amp;b=2">링크</a>',
    '<table style="min-width:50px"><colgroup><col style="min-width:25px" /></colgroup><tbody><tr><td colspan="2" rowspan="1">칸</td></tr></tbody></table>',
    '<div align="center"><font color="red">이관된 글</font></div>',
    '<p>3 &lt; 5 &amp; 한글</p>',
  ])('%s', (html) => {
    expect(sanitizeContent(html)).toBe(html)
  })

  it('본문이 없으면 빈 문자열', () => {
    expect(sanitizeContent(null)).toBe('')
  })
})
