# ShitokAI: ვიდეოს სცენარი (voiceover)

Final video: `out/shitokai_demo.mp4`, 1080x1920, 30 fps, 1:54.6.
The first 12.6 s are the team intro with its own sound. The voiceover starts after it.

Times are positions in the final video. Scene lengths live in `timing.js` (`window.SCENES`).
Georgian reads at roughly 2 words per second, so each segment is written to fit its slot with a short breath at the end.

| # | Take | Start | End | Scene | Covers |
|---|------|-------|-----|-------|--------|
| 0 | take_0 | 0:00.0 | 0:12.6 | Team intro | (no voiceover, original sound) |
| 1 | take_1 | 0:12.9 | 0:22.6 | პრობლემა | what problem it solves |
| 2 | take_2 | 0:22.9 | 0:37.6 | გადაწყვეტა · დემო | the solution, short demo |
| 3 | take_3 | 0:37.9 | 0:47.1 | Knowledge base | self-refilling knowledge base |
| 4 | take_4 | 0:47.4 | 0:58.1 | Retrieval | retrieval algorithms |
| 5 | take_5 | 0:58.4 | 1:10.1 | Ranking engine | constrained optimization |
| 6 | take_6 | 1:10.4 | 1:22.1 | უსაფრთხოება | multi-layer safety |
| 7 | take_7 | 1:22.4 | 1:31.1 | MCP სერვერი | custom MCP server |
| 8 | take_8 | 1:31.4 | 1:41.6 | ხასიათები | auction tactics as personas |
| 9 | take_9 | 1:41.9 | 1:49.1 | ტექნოლოგიები | technologies, libraries, tools |
| 10 | take_10 | 1:49.4 | 1:54.6 | დასასრული | closing line |

## ტექსტი

**1 · პრობლემა (0:12.9, 9.7 წმ)**
აუქციონზე კარგი მანქანის მოგება ძნელია. სულ უნდა უყურო, უნდა იცოდე რეალურად რა დაგიჯდება, და უნდა იცოდე როგორ დადო ბიდი. ამ ყველაფერს ერთი ადამიანი ვერ აუდის.

**2 · გადაწყვეტა და დემო (0:22.9, 14.7 წმ)**
ამიტომ გავაკეთეთ ShitokAI. შენ აყენებ მაქსიმალურ მანდატს და ეუბნები რა გინდა და რა არ გინდა. დანარჩენს ის აკეთებს: ამ ჩარჩოში ყველა ლოტს აფასებს და საუკეთესო ტაქტიკით ცდილობს, რომ ყველაზე კარგი გარიგება მოგიგოს.

**3 · Knowledge base (0:37.9, 9.2 წმ)**
ახლა, როგორ მუშაობს. ცოდნის ბაზა თავის თავს ავსებს: ყოველ დღე pipeline ეშვება, myauto-დან და myparts-იდან ახალ ფასებს აგროვებს და ბაზაში upsert-ით წერს.

**4 · Retrieval (0:47.4, 10.7 წმ)**
ძებნისთვის hybrid search გვაქვს: ვექტორული და ტექსტური ძებნა ერთად, შედეგებს კი Reciprocal Rank Fusion აერთიანებს. ფულის ციფრებს ძებნას არ ვანდობთ, ისინი ზუსტი query-ებით ითვლება.

**5 · Ranking engine (0:58.4, 11.7 წმ)**
მერე მოდის ranking engine. თითო ლოტზე ვითვლით მოგების ალბათობას გამრავლებულს მარჟაზე, რისკის გამოკლებით. და ვხსნით ოპტიმიზაციის ამოცანას: რომელი კომბინაცია იძლევა მაქსიმუმს ისე, რომ ბიუჯეტი არ დაირღვეს.

**6 · უსაფრთხოება (1:10.4, 11.7 წმ)**
უსაფრთხოება ხუთი ფენაა. გამყიდველის ტექსტი აგენტამდე ვერ აღწევს. ფულს კოდი ითვლის, არა მოდელი. ლიმიტს კი Solana-ზე სმარტ კონტრაქტი იცავს. ორას სიმულაციაში წესი ერთხელაც არ დარღვეულა.

**7 · MCP სერვერი (1:22.4, 8.7 წმ)**
აუქციონთან აგენტი ჩვენი MCP სერვერით ლაპარაკობს. თორმეტი ტიპიზებული tool: ძებნა, ბიდი, გადახდა, დავა.

**8 · ხასიათები (1:31.4, 10.2 წმ)**
ავიღეთ აუქციონების ცნობილი ტაქტიკები: sniping, jump bidding, bid shading, და თითო ცალკე ხასიათად ვაქციეთ. ლიმიტს ვერცერთი ვერ გადადის.

**9 · ტექნოლოგიები (1:41.9, 7.2 წმ)**
აგენტი Python-ზე და Claude-ზეა, ბაზა Postgres და pgvector, აუქციონი TypeScript-ზე, მანდატი Solana-ზე, ინტერფეისი React-ზე.

**10 · დასასრული (1:49.4, 5.2 წმ)**
ეს არის ShitokAI. ყიდულობს შენს მაგივრად და შენს ლიმიტს არასდროს სცდება.

## ჩაწერა და სინქრონი

1. Voiceover Studio: `node server.js <...>/video/out/shitokai_demo.mp4 <outDir> <...>/video/out/cues.json`. The cue file already holds the ten take start times.
2. Record takes 1 to 10. Take 0 is the intro, leave it empty.
3. If a take runs long or short: `node sync-voice.mjs <takesDir>` measures where speech really ends in each take and rewrites the scene lengths in `timing.js`. It stops with an error if the total would pass 2:00.
4. `npm run build`, then `node assemble.mjs --voice <takesDir>` writes `out/shitokai_demo_voiced.mp4` with the takes mixed in at their scene starts.

To change pacing by hand, edit `seconds` in `timing.js` and run `npm run build`. Every animation inside a scene is placed as a fraction of the scene, so it re-times itself.
