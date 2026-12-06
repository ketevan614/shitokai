# ShitokAI: ვიდეოს სცენარი (voiceover)

Final video: `out/shitokai_demo.mp4`, 1920x1080 (landscape), 30 fps, 1:55.1.
The first 12.6 s are the team intro with its own sound. The voiceover starts after it.

Times are positions in the final video. Scene lengths live in `timing.js` (`window.SCENES`).
The lines are sized for a brisk, natural pace (a little over 2 words per second). The total has under 5 s of slack before 2:00, so don't add words without cutting some.

| # | Take | Start | End | Scene |
|---|------|-------|-----|-------|
| 0 | take_0 | 0:00.0 | 0:12.6 | Team intro (no voiceover) |
| 1 | take_1 | 0:12.9 | 0:26.1 | პრობლემა |
| 2 | take_2 | 0:26.4 | 0:41.6 | გადაწყვეტა · დემო |
| 3 | take_3 | 0:41.9 | 0:54.6 | Knowledge base |
| 4 | take_4 | 0:54.9 | 1:02.6 | Retrieval |
| 5 | take_5 | 1:02.9 | 1:15.1 | Ranking engine |
| 6 | take_6 | 1:15.4 | 1:27.1 | უსაფრთხოება |
| 7 | take_7 | 1:27.4 | 1:33.6 | MCP სერვერი |
| 8 | take_8 | 1:33.9 | 1:42.1 | ხასიათები |
| 9 | take_9 | 1:42.4 | 1:49.6 | ტექნოლოგიები |
| 10 | take_10 | 1:49.9 | 1:55.1 | დასასრული |

## ტექსტი

**1 · პრობლემა (0:12.9, 13.2 წმ)**
აუქციონზე კარგი მანქანის მოგება ძალიან ძნელია. სულ უნდა უყურო, უნდა იცოდე რეალურად რა დაგიჯდება, და უნდა იცოდე როგორ დადო ბიდი. თანაც, ბევრი ქართველისთვის ასეთ აპლიკაციებში გარკვევა, მით უმეტეს ინგლისურად, დიდი თავის ტკივილია.

**2 · გადაწყვეტა და დემო (0:26.4, 15.2 წმ)**
ამ პრობლემის გადასაჭრელად გავაკეთეთ ShitokAI. შენ აყენებ მაქსიმალურ მანდატს და აგენტს ეუბნები რა გინდა და რა არ გინდა. ამ ჩარჩოებში ის ავტონომიურად მოქმედებს: ყველა ლოტს აფასებს და მათემატიკურად საუკეთესო ტაქტიკით ცდილობს, ყველაზე კარგი გარიგება მოიგოს.

**3 · Knowledge base (0:41.9, 12.7 წმ)**
როგორ მუშაობს: აგენტს აქვს ცოდნის ბაზა ქართულ სამანქანო ბაზარზე და ყველა ფასზე, რაც მანქანის ჩამოყვანას და შეკეთებას სჭირდება. ბაზა თვითონ ახლდება: ყოველ დღე pipeline ეშვება რომელიც ბევრი შესაძლო წყაროდან ახალ ფასებსა და ინფორმაციას აგროვებს.

**4 · Retrieval (0:54.9, 7.7 წმ)**
ძებნისთვის hybrid search გვაქვს: ვექტორული და ტექსტური ძებნა ერთად, შედეგებს კი Reciprocal Rank Fusion აერთიანებს.

**5 · Ranking engine (1:02.9, 12.2 წმ)**
შემდეგ მოდის ranking engine. ჩვენი ალგორითმი თითო ლოტზე ითვლის მოგების ალბათობას გამრავლებულს მარჟაზე, რისკის გამოკლებით. მერე ვხსნით ოპტიმიზაციის ამოცანას: რომელი კომბინაცია იძლევა მაქსიმუმს ისე, რომ ბიუჯეტი არ დაირღვეს.

**6 · უსაფრთხოება (1:15.4, 11.7 წმ)**
გვაქვს უსაფრთხოების ხუთი ფენა. გამყიდველის ტექსტი აგენტამდე ვერ აღწევს. ფულთან დეტერმინისტული კოდი მუშაობს, არა მოდელი. ლიმიტს კი Solana-ზე სმარტ კონტრაქტი იცავს. ორას სიმულაციაში წესი ერთხელაც არ დარღვეულა.

**7 · MCP სერვერი (1:27.4, 6.2 წმ)**
აუქციონთან აგენტი ჩვენი MCP სერვერით ლაპარაკობს. თორმეტი tool გვაქვს: ძებნა, ბიდი, გადახდა, დავა.

**8 · ხასიათები (1:33.9, 8.2 წმ)**
გამოვიკვლიეთ აუქციონების ცნობილი ტაქტიკები: sniping, jump bidding, bid shading, და თითოეული ცალკე აგენტის ხასიათად და მოქმედების მეთოდად ვაქციეთ.

**9 · ტექნოლოგიები (1:42.4, 7.2 წმ)**
აგენტი Python-ზე და Claude-ზეა, ბაზა Postgres და pgvector, აუქციონი TypeScript-ზე, მანდატი Solana-ზე, ინტერფეისი React-ზე.

**10 · დასასრული (1:49.9, 5.2 წმ)**
სწორედ ესაა ShitokAI: აგენტური აპლიკაცია, რომელიც წარმოუდგენლად რთულ საქმეს რამდენიმე კლიკში აგვარებს.

## რა შეიცვალა შენს ვერსიასთან შედარებით

Your version was about 265 words, roughly 2:10 of speech; with the 12.6 s intro that passes 2:00. Cuts and fixes, nothing else touched:

- **1**: removed "ამ ყველაფერის აწონ-დაწონვა და განხორციელება ურთულესია" (the three points before it already say it); "ინგლისურ ენაზე" → "ინგლისურად". The English/complexity point stays and now has its own card on screen.
- **2**: "შენს მიერ დაყენებულ ჩარჩოებში, ის" → "ამ ჩარჩოებში ის".
- **3**: shortened the two long clauses, same meaning ("უქმნის სრულ წარმოდგენას…", "თვითშევსებადი და განახლებადია… ბაზას შესაბამისად აახლებს").
- **5**: "შევიმუშავეთ ალგორითმი, რომელიც" → "ჩვენი ალგორითმი"; "ვაყენებთ ოპტიმიზაციის ამოცანას" → "ვხსნით ოპტიმიზაციის ამოცანას" (the engine solves it).
- **6**: removed "აგენტის მუშაობს სრულიად უსაფრთხოა" (typo "მუშაობს", and "completely safe" is a claim a judge can attack; the five layers and the zero-violations result make the point).
- **7**: "თორმეტი თული კატეგორიებიდან ძებნა…" → "თორმეტი tool გვაქვს: ძებნა…" (the original did not parse).
- **8**: "ჩვენ გამოვიკვლიეთ" → "გამოვიკვლიეთ"; "თითოეული შესაბამისი აგენტის ხასიათად" → "თითოეული ცალკე აგენტის ხასიათად".
- **4, 9, 10**: unchanged.

## ჩაწერა და სინქრონი

1. Voiceover Studio: `node server.js <...>/video/out/shitokai_demo.mp4 <outDir> "<cues>"`, where `<cues>` is the text inside `video/out/cues.json` (the JSON array itself, not the file path). It holds the ten take start times.
2. Record takes 1 to 10. Take 0 is the intro, leave it empty.
3. If a take runs long or short: `node sync-voice.mjs <takesDir>` measures where speech really ends in each take and rewrites the scene lengths in `timing.js`. It stops with an error if the total would pass 2:00.
4. `npm run build`, then `node assemble.mjs --voice <takesDir>` writes `out/shitokai_demo_voiced.mp4` with the takes mixed in at their scene starts.

To change pacing by hand, edit `seconds` in `timing.js` and run `npm run build`. Every animation inside a scene is placed as a fraction of the scene, so it re-times itself.
