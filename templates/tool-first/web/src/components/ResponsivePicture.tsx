export interface ResponsivePictureProps {
  src?: string
  fallbackSrc?: string
  avifSrcset?: string
  webpSrcset?: string
  webpSrc?: string
  alt: string
  width: number
  height: number
  priority?: boolean
}

export function ResponsivePicture({
  src,
  fallbackSrc,
  avifSrcset,
  webpSrcset,
  webpSrc,
  alt,
  width,
  height,
  priority = false,
}: ResponsivePictureProps) {
  const resolvedSrc = src ?? fallbackSrc ?? ''
  const resolvedWebp = webpSrcset ?? webpSrc

  return (
    <figure className="mt-6 mb-0" style={{ marginInline: 0 }}>
      <picture>
        {avifSrcset && <source type="image/avif" srcSet={avifSrcset} />}
        {resolvedWebp && <source type="image/webp" srcSet={resolvedWebp} />}
        <img
          src={resolvedSrc}
          alt={alt}
          width={width}
          height={height}
          loading={priority ? 'eager' : 'lazy'}
          fetchPriority={priority ? 'high' : 'auto'}
          decoding="async"
          style={{ maxWidth: '100%', height: 'auto' }}
          className="block h-auto max-w-full rounded-lg"
        />
      </picture>
    </figure>
  )
}
