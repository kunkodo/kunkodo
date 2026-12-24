import type { Author } from "@kunkodo/protocol"
import { useInApp } from "../../AppContext.tsx"
import { useAuthor } from "../../hooks/useTeam.ts"

function KnownAuthor({ author }: { readonly author: Author }) {
  const { name, writtenName, isYou } = useAuthor()(author)
  const notes = [...(isYou ? ["you"] : []), ...(writtenName === name ? [] : [`was ${writtenName}`])]
  return (
    <>
      {name}
      {notes.length === 0 ? null : (
        <span className="font-normal text-muted-foreground"> ({notes.join(", ")})</span>
      )}
    </>
  )
}

/**
 * Who wrote a record: the member's name as it is now, marked where that is the
 * reader, with the name it was written under where that differs (0008). An
 * author no member is known for keeps the name written.
 */
export function AuthorName({ author }: { readonly author: Author }) {
  return useInApp() ? <KnownAuthor author={author} /> : author.name
}
