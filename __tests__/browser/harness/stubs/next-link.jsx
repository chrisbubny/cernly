// Test stub for next/link — renders a plain anchor.
export default function Link({ href, children, prefetch, replace, scroll, shallow, legacyBehavior, passHref, ...rest }) {
  return <a href={typeof href === 'string' ? href : href?.pathname || '#'} {...rest}>{children}</a>;
}
