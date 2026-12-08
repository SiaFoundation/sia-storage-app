import { terms } from '../terms'
import { ExplorerMock } from './ExplorerMock'
import { FinderMock } from './FinderMock'
import { PhotoPile } from './PhotoPile'

/** This platform's file manager with the folder in it, or the photos where none is drawn. */
export function FolderArt({ finderName }: { finderName: string }) {
  switch (terms.folderArt) {
    case 'finder':
      return <FinderMock finderName={finderName} />
    case 'explorer':
      return <ExplorerMock finderName={finderName} />
    case null:
      return <PhotoPile mode="preview" />
  }
}
