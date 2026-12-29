export interface ResponsivePictureProps {
  src: string
  avifSrcset?: string
  webpSrcset?: string
  alt: string
  width: number
  height: number
  priority?: boolean
}

export function ResponsivePicture({
  src,
  avifSrcset,
  webpSrcset,
  alt,
  width,
  height,
  priority = false,
}: ResponsivePictureProps) {
  return (
    <figure className="mt-5 mb-0" style={{ marginInline: 0 }}>
      <picture>
        {avifSrcset && <source type="image/avif" srcSet={avifSrcset} />}
        {webpSrcset && <source type="image/webp" srcSet={webpSrcset} />}
        <img
          src={src}
          alt={alt}
          width={width}
          height={height}
          loading={priority ? 'eager' : 'lazy'}
          fetchPriority={priority ? 'high' : 'auto'}
          decoding="async"
          style={{ maxWidth: '100%', height: 'auto' }}
          className="block h-auto max-w-full rounded-xl"
        />
      </picture>
    </figure>
  )
}
