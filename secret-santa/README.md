# Secret Santa site

Nine participants, one shared group, private matches, shared wishlists.

## Put it online

The site has a small server function that stores the shared data, so Netlify
has to build it. Use one of these two methods. Dragging only `index.html`
onto Netlify will NOT work.

### Option A: GitHub (no terminal)

1. Unzip the download.
2. On github.com, create a new repository (private is fine).
3. Choose "uploading an existing file", then drag in everything INSIDE the
   unzipped folder, keeping the `public` and `netlify` folders. Commit.
4. On Netlify: Add new project > Import an existing project > GitHub, pick
   the repository and deploy. The settings are read from `netlify.toml`.

### Option B: Netlify command line (needs Node.js 20 or newer)

In the unzipped folder:

    npm install
    npx netlify-cli login
    npx netlify-cli deploy --prod

Choose "Create & configure a new project" the first time, or pick your existing
site to keep its address.

## First visit

1. Open the site yourself BEFORE sharing it. The first person to set it up
   chooses the organiser password.
2. Enter the nine names and draw.
3. Share the site address. Everyone uses the same plain link.

To carry over a group from the old version, open the new site with the old
`#g=...` part added to the end of its address, and leave "Keep the draw" ticked.

Netlify may make new projects private. If friends see a sign-in page, change
the project's visibility to public.

## Check it works

Open the site on two phones. Add a wish on one; the wish count updates on the
other within a few seconds.

## Good to know

- Matches are only sent to the person who opens that name. A name without a PIN
  can be opened by anyone with the link, so ask everyone to set one.
- Forgotten PIN: Organiser tools > Reset a forgotten PIN.
- Five wrong tries lock a PIN or the organiser password for up to 5 minutes.
- Forgotten organiser password: in the Netlify dashboard, open Blobs >
  `secret-santa` and delete the `group` entry, then set up again.
- Whoever manages the Netlify account can read the stored data.
- Open pages check for changes every 6 seconds (once a minute when idle), which
  counts towards your Netlify plan's usage.
