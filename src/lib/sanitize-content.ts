// 게시글 본문 HTML을 화면에 출력하기 직전에 위험한 태그·속성을 제거하는 유틸리티
import sanitizeHtml from 'sanitize-html'

const COLOR = [/^#[0-9a-f]{3,8}$/i, /^rgba?\([\d\s,.%]+\)$/i, /^[a-z]+$/i]
const LENGTH = [/^\d+(\.\d+)?(px|%)$/]
const TEXT_ALIGN = [/^(left|center|right|justify)$/]

/**
 * 에디터(Tiptap)가 만드는 서식과 이관된 글의 옛 마크업(`<div align>`·`<font>`)만 허용한다.
 * 에디터에 서식 확장을 추가하면 여기에도 추가해야 화면에 보인다.
 * class를 전부 허용하면 `fixed inset-0`으로 화면을 덮는 가짜 화면을 만들 수 있어 값을 제한한다.
 */
const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'hr', 'div', 'span', 'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'mark', 'sub', 'sup',
    'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'a', 'img',
    'table', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  ],
  allowedAttributes: {
    a: ['href', 'target', 'rel', 'title'],
    img: ['src', 'alt', 'title', 'width', 'height'],
    ol: ['start', 'type'],
    font: ['color', 'size'],
    div: ['align'],
    p: ['align'],
    th: ['colspan', 'rowspan', 'colwidth'],
    td: ['colspan', 'rowspan', 'colwidth'],
    '*': ['style'],
  },
  allowedClasses: {
    a: ['text-sky-600', 'underline'],
    img: ['max-w-full', 'rounded-lg', 'my-2'],
  },
  allowedStyles: {
    '*': { color: COLOR, 'background-color': COLOR, 'text-align': TEXT_ALIGN },
    table: { width: LENGTH, 'min-width': LENGTH },
    col: { width: LENGTH, 'min-width': LENGTH },
  },
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesByTag: { img: ['http', 'https'] },
}

export function sanitizeContent(html: string | null | undefined): string {
  return html ? sanitizeHtml(html, OPTIONS) : ''
}
