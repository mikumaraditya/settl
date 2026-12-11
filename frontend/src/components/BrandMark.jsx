export default function BrandMark({ size = 22 }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
    >
      <image href={`${import.meta.env.BASE_URL}favicon.svg?v=loops`} width="24" height="24" />
    </svg>
  )
}
