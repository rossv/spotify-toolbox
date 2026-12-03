// GitHub Pages embeds the commit that produced this bundle.
export const BUILD_ID =
  import.meta.env.VITE_BUILD_ID?.slice(0, 12) || 'local build'
