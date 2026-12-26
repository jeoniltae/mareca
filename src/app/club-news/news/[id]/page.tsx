
import { createClient } from '@/lib/supabase-server'
import { formatDateTime } from '@/lib/date'
import { articleJsonLd, toJsonLdHtml } from '@/lib/json-ld'
import { PageHeader } from '@/components/shared/PageHeader'
import { notFound } from 'next/navigation'
import { ViewTracker } from '@/features/posts/ViewTracker'
import { PostActions } from '@/features/posts/PostActions'
import { getIsAdmin } from '@/lib/admin'
import { PostImageGallery } from '@/features/posts/PostImageGallery'
import { PostFileDownloadList } from '@/features/posts/PostFileDownloadList'
import { VideoPlayer } from '@/features/posts/VideoPlayer'
import { getPostVideo } from '@/features/posts/video-actions'
import { videoObjectJsonLd } from '@/lib/json-ld'
import { sanitizeContent } from '@/lib/sanitize-content'
import { Eye, Calendar, Tag, User } from 'lucide-react'
import { ShareButtons } from '@/components/shared/ShareButtons'
import { BackToListLink } from '@/components/shared/BackToListLink'

interface Props {
  params: Promise<{ id: string }>
}

export async function generateMetadata({ params }: Props) {
  const { id } = await params
  const supabase = await createClient()
  const [{ data }, video] = await Promise.all([
    supabase.from('posts').select('title, content').eq('id', id).single(),
    getPostVideo(id),
  ])
  const rawText = data?.content?.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() ?? ''
  const description = rawText.slice(0, 120) || '마스터스개혁파총회 게시글입니다.'
  const contentImage = data?.content?.match(/<img[^>]+src="([^"]+)"/)
  const muxThumbnail = video?.status === 'ready' && video.mux_playback_id
    ? `https://image.mux.com/${video.mux_playback_id}/thumbnail.jpg`
    : null
  const imageUrl = contentImage?.[1] ?? muxThumbnail ?? '/images/logo.png'
  return {
    title: data?.title ?? '게시글',
    description,
    openGraph: {
      title: data?.title ?? '게시글',
      description,
      images: [{ url: imageUrl, alt: data?.title ?? '' }],
      type: 'article',
    },
    twitter: {
      card: muxThumbnail ? 'summary_large_image' : 'summary',
      title: data?.title ?? '게시글',
      description,
      images: [imageUrl],
    },
    alternates: { canonical: `${process.env.NEXT_PUBLIC_SITE_URL}/club-news/news/${id}` },
  }
}

export default async function ClubNewsDetailPage({ params }: Props) {
  const { id } = await params
  const supabase = await createClient()

  const [{ data: post }, { data: { user } }, { data: postImages }, { data: postAttachments }, isAdmin, postVideo] = await Promise.all([
    supabase.from('posts').select('*, profiles(nickname)').eq('id', id).single(),
    supabase.auth.getUser(),
    supabase.from('post_images').select('id, url').eq('post_id', id).order('display_order'),
    supabase.from('post_attachments').select('id, file_name, file_url, file_size').eq('post_id', id),
    getIsAdmin(),
    getPostVideo(id),
  ])

  if (!post) return notFound()

  const isAuthor = user?.id === post.user_id
  const date = formatDateTime(post.created_at)

  return (
    <>
      <PageHeader
        title="소식"
        breadcrumbs={[
          { label: '클럽소식', href: '/club-news' },
          { label: '소식', href: '/club-news/news' },
          { label: post.title },
        ]}
        backgroundImage="/images/breadcrumb/john_knox.jpg"
        bgColor="bg-slate-800"
      />

      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="mb-6 pb-5 border-b border-slate-200">
          <div className="flex items-center gap-2 mb-3 text-sm text-slate-500">
            <Tag size={13} />
            <span>{post.category}</span>
          </div>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900 mb-4 leading-snug">
            {post.title}
          </h1>
          <div className="flex items-center justify-between flex-wrap gap-3">
            <div className="flex items-center gap-4 text-sm text-slate-500">
              <span className="flex items-center gap-1 font-medium text-slate-700"><User size={13} />
                {(post.profiles as { nickname: string | null } | null)?.nickname ?? '알 수 없음'}
              </span>
              <span className="flex items-center gap-1">
                <Calendar size={13} />
                {date}
              </span>
              <span className="flex items-center gap-1">
                <Eye size={13} />
                {post.views}
              </span>
            </div>

            {(isAuthor || isAdmin) && <PostActions id={id} basePath="/club-news/news" />}
          </div>
        </div>

        <div
          className="prose prose-slate max-w-none"
          dangerouslySetInnerHTML={{ __html: sanitizeContent(post.content) }}
        />

        <PostImageGallery images={postImages ?? []} />
        <PostFileDownloadList attachments={postAttachments ?? []} />

        {/* Mux 동영상 */}
        {postVideo && (
          <div className="mt-8">
            <p className="mb-2 text-sm font-medium text-slate-700">첨부 동영상</p>
            <VideoPlayer playbackId={postVideo.mux_playback_id} status={postVideo.status} />
          </div>
        )}

        <ViewTracker id={id} boardPath="/club-news/news" />

        {post.youtube_url && (
          <div className="mt-8 p-4 bg-slate-50 rounded-xl border border-slate-200">
            <p className="text-sm font-medium text-slate-700 mb-2">첨부 영상</p>
            <a
              href={post.youtube_url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-sky-600 hover:underline break-all"
            >
              {post.youtube_url}
            </a>
          </div>
        )}

        <div className="mt-10 pt-6 border-t border-slate-200">
          <ShareButtons title={post.title} description={post.content?.replace(/<[^>]+>/g, '').slice(0, 100)} />
        </div>

        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: toJsonLdHtml(
              articleJsonLd({
                title: post.title,
                description: post.content?.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) ?? '',
                url: `${process.env.NEXT_PUBLIC_SITE_URL}/club-news/news/${id}`,
                datePublished: post.created_at ?? undefined,
                dateModified: post.updated_at ?? undefined,
                authorName: (post.profiles as { nickname: string | null } | null)?.nickname ?? undefined,
              })
            ),
          }}
        />
        {postVideo?.status === 'ready' && postVideo.mux_playback_id && (
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: toJsonLdHtml(
                videoObjectJsonLd({
                  title: post.title,
                  description: post.content?.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) ?? '',
                  playbackId: postVideo.mux_playback_id,
                  uploadDate: postVideo.created_at ?? undefined,
                })
              ),
            }}
          />
        )}
        <div className="mt-4">
          <BackToListLink
            fallbackHref="/club-news/news"
            className="text-sm text-slate-500 hover:text-slate-800 transition-colors"
          />
        </div>
      </div>
    </>
  )
}
