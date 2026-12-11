import dark from './assets/sia-storage-dark.png'
import light from './assets/sia-storage-light.png'

/** The sia.storage wordmark that heads every view of the window. */
export function Wordmark() {
  return (
    // One image for each theme. A filter that inverts the dark one for a light
    // background also changes its coloured squares, to pale pink and near black.
    <picture>
      <source srcSet={dark} media="(prefers-color-scheme: dark)" />
      <img className="h-auto w-[132px]" src={light} alt="sia.storage" />
    </picture>
  )
}
