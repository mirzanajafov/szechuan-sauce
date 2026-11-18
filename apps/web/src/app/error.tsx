'use client'

export default function DemoError({ reset }: { reset: () => void }) {
  return (
    <main>
      <h1>Szechuan</h1>
      <p role="status">Something went wrong on this page. Try again, or reload it.</p>
      <button
        type="button"
        onClick={() => {
          reset()
        }}
      >
        Try again
      </button>
    </main>
  )
}
