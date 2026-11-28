# Legacy importer reference

Source inspected: https://github.com/rossv/spotify-add-from-list/blob/main/spotify.py
Blob SHA at inspection: `9f850e222c306f9c0ac5c1a43bdaad88b3d49e78`.

The script uses Python `requests`, `csv`, `os` (and unused `base64`). It reads CLIENT_ID, CLIENT_SECRET, REDIRECT_URI and SPOTIFY_AUTH_CODE from environment; exchanges code at `https://accounts.spotify.com/api/token`, prints tokens, fetches `/v1/me`, creates a playlist named `My New AI Playlist` via `/v1/users/{user_id}/playlists`, opens a hardcoded local CSV, reads first column, splits on `. ` and then ` - `, searches `/v1/search` with query `song_name artist:artist_name`, takes first result and posts one URI at a time to `/v1/playlists/{playlist_id}/tracks`. It prints results/errors. This is legacy behavior, not a safe or current implementation. Do not port token logging, hardcoded path, secret auth, first-result assumption, or obsolete endpoints.

Representative input (synthetic):
```csv
1. Yellow - Coldplay
2. Dreams - Fleetwood Mac
3. Here Comes the Sun - The Beatles
```

Relevant original parsing logic (excerpt):
```python
reader = csv.reader(file)
for row in reader:
    split_row = row[0].split('. ', 1)
    if len(split_row) < 2:
        continue
    _, song_info = split_row
    song_name, artist_name = song_info.split(' - ', 1)
    query = f'{song_name} artist:{artist_name}'
```
The full original source remains available at the linked repository. The excerpt and behavior description are enough to port the legacy format; improve malformed-row handling.
