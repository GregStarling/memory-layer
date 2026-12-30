/**
 * Two things that somebody says, the second a day after the first, as people say them. Written by
 * hand: some before there was a rule, others to test it, the last of those that both hold to attack it.
 */
type Pair = [earlier: string, later: string];
const pairs = (lines: string): Pair[] =>
  lines
    .trim()
    .split('\n')
    .map((line) => line.split(' | ') as Pair);

/** The first no longer holds. */
export const REPLACED = pairs(`
Priya leads the mobile team. | Marcus leads the mobile team now.
The mobile team is led by Priya. | The mobile team is led by Marcus now.
Priya is the lead of the mobile team. | From today Marcus is the lead of the mobile team.
The mobile team lead is Priya. | The mobile team lead is Marcus.
Priya leads the mobile team. | Marcus takes over the mobile team from Priya.
The lead of the mobile team is Priya. | The mobile team has a new lead: Marcus.
We deploy to eu-west. | We switched from eu-west to us-east.
Billing uses Postgres. | Billing moved to MySQL.
Billing uses Postgres. | Billing uses MySQL now.
Our standup is at nine. | Our standup is at ten now.
The standup is at 9:15. | The standup is at 9:30.
The weekly sync is on Monday. | The weekly sync is on Thursday from now on.
The weekly sync is on Monday. | The weekly sync moved from Monday to Thursday.
My dentist is Dr Lowe. | My dentist is Dr Hart.
My dentist is Dr Lowe. | My new dentist is Dr Hart.
I live in Leeds. | I live in Porto now.
I live in Leeds. | I moved from Leeds to Porto.
I work at Acme. | I work at Globex now.
The front door code is 4821. | The front door code is 9034.
The wifi password is bluefish. | The wifi password is redkite now.
The catalog service language is Kotlin. | The catalog service language is Elixir.
Catalog language is Kotlin. | Catalog language is Scala.
The user prefers TypeScript for language. | The user prefers Go for language.
I prefer Vim as my editor. | I prefer Emacs as my editor now.
I use Vim as my editor. | I use Helix as my editor these days.
My editor is Vim. | My editor is Zed.
The CEO is Alice Grant. | The CEO is Robert Hale.
Alice Grant is the CEO. | Robert Hale is the CEO now.
The release day is Friday. | The release day is Tuesday.
Releases go out on Friday. | Releases go out on Tuesday now.
Osprey is hosted in Oregon. | Osprey is hosted in Mumbai now.
Osprey is hosted in Oregon. | Osprey is now hosted in Mumbai.
Osprey is written in Java. | Osprey is written in Rust now.
Osprey stores its data in MySQL. | As of today, Osprey stores its data in SQLite.
The invoice limit is 500 euros. | The invoice limit is 800 euros.
The retry limit is 3. | The retry limit is 5.
Dana handles payroll. | Omar handles payroll now.
Dana handles payroll. | Payroll is handled by Omar now, not Dana.
Lena is on support duty. | Tobias is on support duty now.
Payroll is handled by Dana. | Payroll is handled by Omar from today.
The keys are with Pete. | The keys are with Marta now.
Theo does judo after school. | Theo does chess after school now.
The hens are on barley mix. | The hens are on oat chaff now.
The hens are on barley mix. | The hens are on oat chaff instead of barley mix.
We are painting the kitchen navy. | We are painting the kitchen cream instead.
The wedding is at Hazel Barn. | The wedding is at Mill House now.
The wedding is at Hazel Barn. | The wedding moved from Hazel Barn to Mill House.
The caterer for the wedding is Two Forks. | The caterer for the wedding is Olive Branch.
Two Forks is catering the wedding. | Olive Branch is catering the wedding now, not Two Forks.
My sister is called Berta. | My sister is called Britta, not Berta.
The meeting is in Room 4. | The meeting is in Room 9 now.
The meeting is in Room 4. | The meeting has moved to Room 9.
Our bank is Barclays. | Our bank is Monzo now.
We bank with Barclays. | We bank with Monzo now.
My phone number is 555 0142. | My phone number is 555 0199.
My phone number ends in 0142. | My phone number ends in 0199 now.
The build runs on Jenkins. | The build runs on Buildkite now.
We track issues in Jira. | We track issues in Linear now.
We track issues in Jira. | We replaced Jira with Linear.
The office is on the third floor. | The office is on the fifth floor now.
Our office is in Berlin. | Our office is in Hamburg now.
The deadline is March 3. | The deadline is March 17.
The deadline for the audit is Friday. | The deadline for the audit is Monday.
The audit deadline is Friday. | The audit deadline moved to Monday.
The budget is 40,000 dollars. | The budget is 55,000 dollars.
The budget for the offsite is 4000 euros. | The budget for the offsite is 6000 euros.
Kestrel ships every Friday. | Kestrel ships every Tuesday now.
Kestrel requires two approvals. | Kestrel requires three approvals now.
Kestrel must use squash merges. | From now on Kestrel must use rebase merges.
The owner of Beacon is Mina. | The owner of Beacon is Lee.
Beacon belongs to Mina. | Beacon belongs to Lee now.
Mina owns Beacon. | Lee owns Beacon now.
Mina owns Beacon. | Lee has taken over Beacon from Mina.
Room 3 is booked for the board. | Room 3 is booked for the interns now.
My flight is on Tuesday. | My flight is on Wednesday now.
My flight lands at 14:05. | My flight lands at 15:40 now.
The tenant in flat 2 is Mr Abel. | The tenant in flat 2 is Ms Crane now.
I drive a Volvo. | I drive a Skoda now.
I get to work by train. | I get to work by bike these days.
My coffee order is a flat white. | My coffee order is a cortado now.
The kids go to Hill School. | The kids go to Park School now.
Dr Shah consults in Room 2. | Dr Shah consults in Room 7 now.
Dr Shah's clinic day is Monday. | Dr Shah's clinic day is Thursday.
Dr Shah sees patients on a Monday. | Dr Shah sees patients on a Thursday now.
Grandma June collects Maya from school. | Uncle Raj collects Maya from school now.
The gate code is 1177. | The gate code changed to 2288.
The car insurance is with Aviva. | The car insurance is with Direct Line now.
We buy eggs from Hollis. | We buy eggs from Wren now.
Support tickets go to Ines. | Support tickets go to Yuki from now on.
The backup job runs at midnight. | The backup job runs at noon now.
Backups are kept for 30 days. | Backups are kept for 90 days now.
The API timeout is 30 seconds. | The API timeout is 10 seconds.
Our contact at the bank is Eva Stone. | Our contact at the bank is Paul Reed now.
The Payments lead is Dana. | Payments goes to Omar now.
The password policy requires 10 characters. | The password policy requires 14 characters now.
The logs are stored in Splunk. | The logs are stored in Loki now.
I report to Helen. | I report to Martin now.
We may not deploy on Fridays. | We may deploy on Fridays from now on.
We don't deploy on Fridays. | We deploy on Fridays from now on.
The heating is set to 19 degrees. | The heating is set to 21 degrees now.
The orchard is under clover. | The orchard is under garlic now.
Sam is running the anniversary. | Farah is running the anniversary now.
Nadia chairs the parents' committee. | Tom chairs the parents' committee now.
The parents' committee is chaired by Nadia. | The parents' committee is chaired by Tom these days.
The chair of the committee is Nadia. | Tom is the chair of the committee now.
The boiler is serviced by Hart and Sons. | The boiler is serviced by Kemp Heating now.
My landlord is Mr Doyle. | My landlord is Mrs Ito.
Our accountant is Finch. | Our accountant is Marlowe now.
The library closes at six. | The library closes at eight now.
The library closes at 18:00. | From today the library closes at 20:00.
The rent is 900 pounds. | The rent is 950 pounds.
The rent is 900 pounds. | The rent went from 900 pounds to 950 pounds.
Choir practice is on Tuesday. | Choir practice is on Wednesday.
Choir practice is on Tuesday. | Choir practice moved to Wednesday.
The bins are collected on Monday. | The bins are collected on Thursday now.
Our car is parked in bay 12. | Our car is parked in bay 30 now.
The spare key is under the mat. | The spare key is in the shed now.
The spare key is in the shed. | The spare key is in the garage now.
The dog sleeps in the kitchen. | The dog sleeps in the hall now.
The clinic is run by Dr Osei. | The clinic is run by Dr Lund now.
Jonas teaches the beginners' class. | Mira teaches the beginners' class now.
Jonas teaches the beginners' class. | Mira has taken over the beginners' class from Jonas.
The newsletter editor is Hugo. | The newsletter editor is Ines.
The newsletter has a circulation of 400 copies. | The newsletter has a circulation of 600 copies now.
We meet in the Blue Room. | We meet in the Red Room now.
We meet at the Anchor. | We meet at the Crown from now on.
I sit next to Paul. | I sit next to Vera now.
My gym is on Mill Lane. | My gym is on Park Road now.
My shift starts at 7:00. | My shift starts at 8:00 now.
My shift starts at seven. | My shift starts at eight now.
I take the 8:10 train. | I take the 8:40 train now.
Mum's surgery is on May 4. | Mum's surgery is on May 11.
The exam date is June 2. | The exam date is June 9.
The minimum order is 20 boxes. | The minimum order is 50 boxes.
The delivery fee is 5 euros. | The delivery fee is 7 euros now.
Shipping costs 5 euros. | Shipping costs 7 euros now.
The support inbox is watched by Leo. | The support inbox is watched by Amy now, not Leo.
Our supplier for flour is Greenmill. | Our supplier for flour is Oakfield.
We get our flour from Greenmill. | We get our flour from Oakfield now.
The site is hosted on Netlify. | The site is hosted on Vercel now.
Page speed is measured with Lighthouse. | Page speed is measured with Calibre now.
The app is written in Swift. | The app is written in Kotlin now.
The main branch is protected by two reviewers. | The main branch is protected by three reviewers now.
Falcon's maintainer is Kwame. | Falcon has a new maintainer: Sofia.
Falcon's maintainer is Kwame. | New maintainer for Falcon: Sofia.
The on-call engineer is Yuki. | The on-call engineer is Tobias.
I use Firefox as my browser. | I use Safari as my browser now.
I use Firefox as my browser. | I switched from Firefox to Safari.
Tests run on every push. | Tests run on every merge now.
The cache expires after 60 seconds. | The cache expires after 300 seconds now.
The cache is flushed at midnight. | The cache is flushed at noon now.
Orders over 50 euros ship free. | Orders over 80 euros ship free now.
The class has 12 pupils. | The class has 15 pupils now.
Lunch is served at noon. | Lunch is served at one now.
The choir is led by Mrs Bell. | The choir has a new leader: Mr Finn.
The passcode is 7731. | The passcode is not 7731, it is 9902.
Pia's favourite colour is green. | Pia's favourite colour is purple now.
Pia lives with her aunt. | Pia lives with her father now.
We don't allow dogs in the garden. | We allow dogs in the garden from now on.
The shop is closed on Sunday. | The shop is open on Sunday now.
Visitors park behind the barn. | Visitors park behind the church now.
Invoices are approved by Greta. | Invoices are approved by Milo instead of Greta.
Petra leads the design team. | Kofi leads the design team now.
The head of sales is Ivo. | The head of sales is now Marta.
Our landlord is Mr Boone. | Our landlord is now Mrs Tate.
My dentist is Dr Hill. | My dentist is Dr Moss now.
The wifi password is bluefish. | The wifi password is redhawk now.
The alarm code is 4417. | The alarm code is 9023 now.
The office is on Bridge Street. | The office has moved to Mill Street.
Sami works at Lidl. | Sami works at Tesco now.
Ines lives in Porto. | Ines lives in Braga now.
Ines lives in Porto. | Ines moved from Porto to Braga.
The deadline is 12 May. | The deadline is 19 May now.
The deadline is 12 May. | The deadline has moved to 19 May.
The standup is at 9:15. | The standup is at 9:45 now.
Our cleaner is Rosa. | Our cleaner is Rosa's cousin Pilar now.
Billing uses MySQL. | Billing uses Postgres now.
Billing uses MySQL. | Billing switched from MySQL to Postgres.
The catalog service language is Java. | The catalog service language is Rust.
My editor is Vim. | I use Emacs as my editor now.
I prefer Python for scripts. | I prefer Go for scripts.
The owner of Heron is Lee. | Mina took over Heron from Lee.
The owner of Heron is Lee. | We replaced Lee with Mina as the owner of Heron.
Omar runs the food bank. | Leila runs the food bank now.
The gym costs 30 euros a month. | The gym costs 35 euros a month now.
The shop opens at 8. | The shop opens at 9 now.
The car is blue. | The car is green now.
The venue is Harlow Hall. | The venue is no longer Harlow Hall, it is the Corn Exchange.
The caterer is Two Forks. | Correction: the caterer is Green Table, not Two Forks.
The plumber is Vince. | The plumber is Otto instead of Vince.
Exports go to Nadia. | Exports go to Nadia's team now.
Tests run in Jest. | Tests run in Vitest now.
The meeting room is Oak. | The meeting room is Elm from now on.
Zoe chairs the parents' council. | Amir chairs the parents' council now.
The parents' council is chaired by Zoe. | The parents' council is chaired by Amir now.
The rota is kept by Jude. | The rota is kept by Nell now.
Kestrel's database is MySQL. | Kestrel's database is SQLite.
The database for Kestrel is MySQL. | Kestrel's database is now Postgres.
Theo sits at table four. | Theo sits at table six now.
The limit is 20 requests. | The limit is 50 requests now.
The bus leaves at 7:40. | The bus leaves at 7:55 now.
Milo is in year three. | Milo is in year four now.
The on-call engineer is Ana. | The on-call engineer is Ben this time around, Ana is off.
The vet is Dr Kay. | We have a new vet: Dr Poe.
Backups are stored in Dublin. | Backups are stored in Frankfurt now.
The site is hosted by Fly. | The site is hosted by Render now.
My phone number ends in 41. | My phone number ends in 77 now.
The choir practises on Monday. | The choir practises on Thursday now.
The report is due on Friday. | The report is due on Monday now.
Our tax adviser is Ms Reed. | Ms Reed handed over to Mr Lund, he is our tax adviser now.
Grace teaches year two. | Grace teaches year five now.
The release day for Pelican is Friday. | Earlier I said the release day for Pelican was Friday. That was a mistake. It's Tuesday.
The database for Kestrel is MySQL. | I told you the database for Kestrel was MySQL. That's wrong. It is SQLite.
My dentist is Dr Hill. | I said earlier that my dentist was Dr Hill. I was wrong, it's Dr Moss.
Theo's after-school club is judo. | Quick update on Theo. The after-school club is ballet.
The lead for Pelican is Lena. | Scratch Lena for Pelican: the right lead is Sofia.
The school pickup for Theo is Grandma June. | Sorry, I mixed things up about Theo. The right school pickup is Uncle Raj.
The caterer for the wedding is Two Forks. | About the wedding: the caterer is Green Table now.
The venue for the retreat is Harlow Hall. | News on the retreat. The venue is the Corn Exchange.
The owner of Heron is Lee. | A correction on Heron: the owner is Mina.
The owner of Heron is Lee. | I made a mistake about Heron. Its owner is Mina.
The review rule for Osprey is two approvals. | On Osprey: the review rule is one approval now.
The colour of the hall is dove grey. | Small change for the hall. The colour is sage.
The vet for Biscuit is Dr Kay. | Forget Dr Kay for Biscuit: the vet is Dr Poe.
The deadline for the grant is 12 May. | I got it wrong about the grant. The deadline is 19 May.
The deadline for the grant is 12 May. | Update for the grant: the deadline is now 19 May.
The hosting region for Kestrel is Sydney. | I was wrong about Kestrel. The hosting region is Mumbai, not Sydney.
My diet is vegetarian. | I said my diet was vegetarian. That was wrong. It's vegan.
The cake for the anniversary is red velvet. | Regarding the anniversary, the cake is lemon now.
The lead for Pelican is Lena. | The lead for Pelican isn't Lena. It's Sofia.
The passcode for the shed is 7731. | The passcode for the shed was 7731, it's 9902 now.
Hanna runs the reading group. | Pavel runs the reading group now.
The treasurer is Moira. | The treasurer is Keith now.
Our accountant is Mr Falk. | We have a new accountant: Ms Orr.
The router password is maple88. | The router password is cedar41 now.
The Lisbon office is led by Rui. | The Lisbon office is led by Carla now.
Aisha works at the library. | Aisha works at the museum now.
The invoice service runs on Kubernetes. | The invoice service runs on Nomad now.
Payments uses Redis. | Payments moved from Redis to Postgres.
The language of the parser is Rust. | The parser language is Go now.
The team lunch is on Wednesday. | The team lunch has moved to Thursday.
The rehearsal starts at 7 pm. | The rehearsal starts at 8 pm now.
The entry fee is 12 euros. | The entry fee went from 12 euros to 15 euros.
Milo's swimming teacher is Jens. | Milo's swimming teacher is Lotte.
The backup drive is in the attic. | The backup drive is in the cellar now.
The contact for the bakery is Yann. | Small correction about the bakery. The contact is Elise.
The size of the order is 40 boxes. | I told you the size of the order was 40 boxes. That was wrong. It's 60 boxes.
The nurse on duty is Kim. | Forget Kim for the night shift: the nurse is Paula.
The API limit is 100 calls. | The API limit is 250 calls now.
Rosa manages the front desk. | Dieter takes over the front desk from Rosa.
My favourite editor is Emacs. | My favourite editor is Helix now.
I use Chrome as my browser. | I use Firefox as my browser now.
Laundry day is Saturday. | Laundry day is Sunday now.
The parcel is with the neighbours. | The parcel is with the porter now.
The sponsor of the race is Volta. | The sponsor of the race isn't Volta, it's Nordwind.
The wifi name is Attic5. | The wifi is called Cellar2 now.
We deploy with Jenkins. | We deploy with GitHub Actions now.
The gate code is 5512. | Heads up, the gate code changed to 8830.
Noor's piano lesson is on Monday. | News about Noor. Her piano lesson is on Tuesday.
The architect is Studio Berg. | We swapped Studio Berg for Atelier Lund as the architect.
The cat eats dry food. | The cat eats wet food now.
The night bus leaves from Bay 4. | The night bus leaves from Bay 9 now.
Selma leads the choir. | Hamid leads the choir now.
The archive is stored in Basel. | The archive is stored in Bern now.
The museum closes at 6. | The museum closes at 7 now.
Hamid reports to Selma. | Hamid reports to Jonas now.
My landlord is Mrs Ott. | My landlord is Mr Frey now.
The course costs 90 euros. | The course costs 120 euros now.
The exam is on 4 May. | The exam is on 11 May now.
Hamid lives in Graz. | Hamid lives in Linz now.
The drummer is Hamid. | The drummer is Jonas now.
The pump is set to 40 percent. | The pump is set to 60 percent now.
The choir is led by Selma. | The choir is now led by Hamid.
Selma works at the port. | Selma works at the airport now.
We rent from Ott. | We rent from Frey now.
The bike is in the shed. | The bike is in the hall now.
`);

/** The first still holds, or nobody can tell. */
export const BOTH_TRUE = pairs(`
Ann leads mobile. | Bob leads web.
Ann leads the mobile team. | Bob leads the web team.
I like tea. | I like coffee.
I like tea. | I like coffee now too.
The main reason is cost. | The main reason is speed of delivery.
The main reason is cost. | Another reason is speed.
Billing uses Postgres. | Shipping uses MySQL.
Billing uses Postgres. | Billing uses Redis for its cache.
Billing uses Postgres. | Billing uses Redis.
Billing uses Postgres. | Billing also uses Redis now.
My sister is Berta. | My sister is a nurse.
My sister is Anna. | My other sister is Berta.
My son is seven. | My son is Leo.
Heron's safety net is smoke tests. | Heron uses unit tests.
Water the ferns every week. | Water the cacti every month.
The ferns need water every week. | The cacti need water every month.
Dana speaks German. | Dana speaks French.
Dana speaks German. | Dana speaks French now.
Dana has a cat. | Dana has a dog.
Dana has a cat. | Dana has a dog now.
Dana likes hiking. | Omar likes hiking.
Dana works on Osprey. | Omar works on Osprey.
Dana works on Osprey. | Omar works on Osprey now.
Dana is on the hiring panel. | Omar is on the hiring panel now.
Dana joined in 2021. | Omar joined in 2023.
Theo does judo after school. | Maya does judo after school.
Theo does judo after school. | Maya does violin after school now.
Theo is allergic to nuts. | Theo is allergic to eggs.
Theo is allergic to nuts. | Maya is allergic to eggs.
Theo is good at maths. | Theo is good at chess.
The kitchen is painted navy. | The hall is painted cream.
The kitchen is painted navy. | The kitchen has oak boards.
The owner of Beacon is Mina. | The owner of Beacon is Dutch.
The owner of Beacon is Mina. | The owner of Harbor is Lee.
The owner of Beacon is Mina. | The owner of Harbor is Lee now.
The owner of Beacon is Mina. | The designer of Beacon is Lee.
The office is on the third floor. | The office is in Berlin.
The office is in Berlin. | The office is open on Saturday.
The office in Berlin is closed on Monday. | The office in Hamburg is closed on Friday.
The deadline for the audit is Friday. | The deadline for the review is Monday.
The deadline for the audit is Friday. | The kickoff for the audit is Monday.
We track issues in Jira. | We track time in Harvest.
We track issues in Jira. | We track issues with a weekly review.
We buy eggs from Hollis. | We buy milk from Wren.
We buy eggs from Hollis. | We buy milk from Wren now.
We buy eggs from Hollis. | We buy apples from Hollis.
Osprey is written in Java. | Kestrel is written in Rust.
Osprey is written in Java. | Kestrel is written in Rust now.
Osprey is hosted in Oregon. | Osprey is hosted by Amazon.
Osprey requires two approvals. | Osprey requires a green build.
Osprey requires two approvals. | Osprey requires a green build now.
Osprey is active. | Osprey is written in Rust now.
Osprey depends on Kestrel. | Osprey depends on Falcon.
Osprey depends on Kestrel. | Osprey depends on Falcon now.
Osprey supports English. | Osprey supports French now.
The retry limit for uploads is 3. | The retry limit for downloads is 5.
The API timeout is 30 seconds. | The database timeout is 10 seconds.
The API accepts JSON. | The API accepts XML now.
The backup job runs at midnight. | The report job runs at noon.
The backup job runs at midnight. | The backup job runs on Sunday.
The backup job writes to the archive. | The backup job writes to the audit log.
Backups are kept for 30 days. | Logs are kept for 90 days.
I drive a Volvo. | My wife drives a Skoda.
I use Vim for code. | I use Word for letters.
I use Vim for code. | I use Word for letters now.
I prefer dark mode. | I prefer short answers.
I prefer Python for scripts. | I prefer Rust for services.
I prefer aisle seats. | I prefer morning flights.
I enjoy jazz. | I enjoy opera.
I enjoy jazz. | I enjoy opera these days.
I play tennis. | I play the piano.
I read novels. | I read poetry.
I went to Oslo in May. | I went to Lima in June.
I have been to Oslo. | I have been to Lima.
I met Helen on Monday. | I met Martin on Tuesday.
I finished the report. | I finished the slides.
I bought a lamp. | I bought a chair.
We hired Ana. | We hired Bruno.
We shipped version 2.1 in March. | We shipped version 2.2 in April.
We sell honey. | We sell candles.
We sell honey. | We sell candles now.
We offer training. | We offer support now.
We need more storage. | We need more memory.
We tested the login page. | We tested the search page.
Always lint before pushing. | Always test before pushing.
Never commit secrets. | Never commit binaries.
Never email the client on Sunday. | Never call the client on Sunday.
The gate squeaks. | The gate is green.
The north field is under clover. | The orchard is under garlic.
The north field is under clover. | The orchard is under garlic now.
The wedding is at Hazel Barn. | The wedding is on Saturday.
The wedding is at Hazel Barn. | The anniversary is at Mill House.
The wedding is at Hazel Barn. | The anniversary is at Mill House now.
Farah invited the Patels. | Farah invited the Coles.
Farah plays the violin. | Farah plays the drums now.
Dr Shah consults in Room 2. | Dr Lund consults in Room 7.
Dr Shah consults in Room 2. | Dr Lund consults in Room 7 now.
Dr Shah consults in Room 2. | Dr Shah consults with Dr Lund.
Grandma June collects Maya from school. | Uncle Raj collects Theo from school now.
The kids like Hill School. | The kids like Park School.
The deposit is 500 euros. | The deposit is due in March.
The budget for travel is 4000 euros. | The budget for food is 900 euros.
The budget for travel is 4000 euros. | The budget for travel is tight.
Clean the filter every month. | Clean the pump every year.
The report lists sales by region. | The report lists sales by product.
Paris is in France. | Lyon is in France.
Paris is a city in France. | Rome is a city in Italy.
Users in Berlin see prices in euros. | Users in London see prices in pounds.
Dana manages Omar. | Dana manages Lena.
Dana manages Omar. | Dana manages Lena now.
One of the founders is Ada. | One of the founders is Grace.
A sponsor of the event is Acme. | A sponsor of the event is Globex.
Nadia chairs the parents' committee. | Tom chairs the finance committee now.
Nadia sings in the choir. | Tom sings in the choir now.
Nadia plays chess. | Tom plays chess now.
Nadia likes the new office. | Tom likes the new office now.
Nadia knows the door code. | Tom knows the door code now.
Nadia uses the blue desk. | Tom uses the red desk now.
Nadia reads the newsletter. | Tom reads the newsletter now.
Nadia lives in Bonn. | Tom lives in Bonn now.
Nadia lives in Bonn. | Tom lives in Turin now.
Nadia has the flu. | Tom has the flu now.
Nadia is on holiday. | Tom is on holiday now.
Nadia is allergic to cats. | Nadia is allergic to dust now.
Nadia is learning Greek. | Nadia is learning Czech now.
Nadia is learning Greek. | Tom is learning Greek now.
Nadia helps in the library. | Tom helps in the library now.
Nadia works with Hugo. | Nadia works with Ines now.
Nadia subscribes to the gazette. | Nadia subscribes to the herald now.
Nadia supports the merger. | Tom supports the merger now.
Nadia attends the weekly review. | Tom attends the weekly review now.
Nadia wants the window seat. | Tom wants the window seat now.
The shop sells bread. | The shop sells cheese now.
The shop sells bread. | The bakery sells bread now.
The shop accepts cash. | The shop accepts cards now.
The shop delivers to Bonn. | The shop delivers to Turin now.
The shop is open on Saturday. | The shop is open on Sunday now.
The shop has a cafe. | The shop has a terrace now.
We ship to France. | We ship to Spain now.
We have customers in Berlin. | We have customers in Oslo now.
We have an office in Berlin. | We moved from Berlin to Oslo.
We fly to Rome in May. | We fly to Oslo in June.
We visited Rome. | We moved from Rome to Oslo.
We buy eggs from Hollis. | We switched from Hollis to Wren for milk.
I love Leeds. | I moved from Leeds to Porto.
My brother lives in Leeds. | I moved from Leeds to Porto.
Priya founded the mobile team. | Marcus takes over the mobile team from Priya.
Priya designed the logo. | Marcus is in charge of the logo now.
The app supports Android. | The app supports iOS now.
The app runs on Android. | The app runs on iOS now.
The app stores photos in the cloud. | The app stores notes in the cloud now.
The app sends alerts by email. | The app sends alerts by text message too.
The library closes at six. | The library opens at nine now.
The library closes at six. | The museum closes at eight now.
The train leaves at 8:10. | The train leaves at 8:40.
The train leaves at 8:10. | The train arrives at 9:05 now.
The bus stops at Mill Lane. | The bus stops at Park Road now.
The rent is 900 pounds. | The deposit is 950 pounds.
The rent is 900 pounds. | The rent is due on Monday.
The minimum order is 20 boxes. | The maximum order is 50 boxes.
The minimum order is 20 boxes. | The minimum order is 12 kilos.
The first runner is Omar. | The second runner is Lena.
The backup contact is Omar. | The emergency contact is Lena.
The contact for billing is Omar. | The contact for press is Lena.
The biggest risk is churn. | The biggest risk is fraud.
Anna's favourite aunt is Rosa. | Anna's oldest aunt is Vera.
Anna's teacher is Mr Finn. | Ben's teacher is Mrs Bell.
Anna's teacher is Mr Finn. | Anna's teacher is Irish.
Omar is the goalkeeper. | Lena is the striker now.
Omar is a doctor. | Lena is a doctor now.
Omar is a doctor. | Omar is a father now.
Omar owes Lena 20 euros. | Omar owes Ben 30 euros now.
Omar sits next to Paul. | Lena sits next to Paul now.
Omar drinks coffee. | Omar drinks water now.
Check the tyres every month. | Check the oil every month.
Always wear gloves in the lab. | Always wear goggles in the lab.
Mira teaches maths. | Mira teaches physics now.
Mira teaches maths. | Jonas teaches maths now.
The bridge is closed to trucks. | The bridge is closed to buses now.
The road is closed until Friday. | The road is closed for repairs.
Milk is in the fridge. | Butter is in the fridge now.
The recipe needs two eggs. | The recipe needs butter.
Hugo is in the kitchen. | Ines is in the kitchen now.
Petra leads the design team. | Kofi leads the sales team now.
Petra leads design. | Kofi leads sales.
Dana speaks German. | Omar speaks German now.
I like tea. | I like coffee now.
I like jazz. | I like techno.
Omar drives a van. | Leila drives a van now.
Omar plays the cello. | Omar plays the oboe now.
We ship to Norway. | We ship to Sweden now.
We ship to Norway. | We now ship to Iceland.
The main reason is cost. | The main reason is speed.
The owner of Beacon is Lee. | The owner of Heron is Mina now.
The owner of Beacon is Lee. | The owner of Beacon is on holiday now.
The owner of Beacon is Lee. | The owner of Beacon is Dutch.
My sister is Anna. | My sister is a nurse now.
My sister lives in Rome. | My brother lives in Oslo now.
My daughter is called Mia. | My daughter is called upon often now.
Kestrel uses Postgres. | Kestrel uses Redis for its queue now.
Kestrel uses Postgres. | Osprey uses MySQL now.
Kestrel uses Postgres. | Kestrel also uses MySQL now.
The office is in Leeds. | We opened an office in York.
The office has a kitchen. | The office has a shower now.
The app runs on iOS. | The app runs on Android now.
The bus stops at the station. | The bus stops at the school now.
The bus stops at the station. | The tram stops at the station now.
The library is open on Monday. | The library is open on Sunday now.
Theo is allergic to nuts. | Theo is allergic to eggs now.
Theo is allergic to nuts. | Maya is allergic to nuts now.
Maya reads detective novels. | Maya reads poetry now.
Milo is learning chess. | Milo is learning Spanish now.
We have a cat. | We have a dog now.
We hired Lee. | We hired Mina.
We met in Berlin. | We met in Oslo.
Ana met Ben in Paris. | Ana met Cem in Paris.
The report mentions Lee. | The report mentions Mina now.
Ada reviewed the budget. | Ben reviewed the budget.
Deliveries come on Tuesday. | Deliveries come on Friday now too.
The committee meets in room 2. | For now the committee meets in room 5.
The office is on Bridge Street. | The office is on Mill Street until June.
The deadline for the grant is 12 May. | The deadline for the award is 19 May now.
Never deploy on Fridays. | Never deploy without a review.
We must tag releases. | We must sign releases now.
The logo has a fox. | The logo has a moon now.
Sami works at Lidl. | Zoe works at Tesco now.
Sami works at Lidl. | Sami works at weekends now.
Sami works with Zoe. | Sami works with Amir now.
Lena is a baker. | Lena is a mother now.
Lena is tall. | Lena is married now.
Lena is from Kiel. | Lena is from the audit team now.
The soup contains celery. | The soup contains leek now.
The fee is 20 euros for adults. | The fee is 10 euros for children now.
The gym costs 30 euros a month. | The pool costs 35 euros a month now.
The train takes two hours. | The bus takes three hours now.
Nora is the captain. | Nora is a coach now.
Nora is the captain of the red team. | Ivy is the captain of the blue team now.
The key is with Paul. | The spare is with Vera now.
Invoices are sent to Greta. | Invoices are sent to Milo now as well.
We support Chrome. | We support Safari now.
We sponsor the choir. | We sponsor the marathon now.
The team includes Ada. | The team includes Cem now.
Alerts go to Slack. | Alerts go to Slack and email now.
The museum shows Klee. | The museum shows Miro now.
One of the hosts is Ada. | One of the hosts is Cem now.
Tom is married to Iris. | Paul is married to Vera now.
The garden needs water. | The garden needs mulch now.
Theo's after-school club is judo. | Quick update on Maya. The after-school club is ballet.
The lead for Pelican is Lena. | Scratch Omar for Osprey: the right lead is Sofia.
The lead for Pelican is Lena. | About Pelican: the database is SQLite.
The owner of Heron is Lee. | A correction on Beacon: the owner is Mina.
The deadline for the grant is 12 May. | About the grant: the form is blue.
The venue for the retreat is Harlow Hall. | News on the wedding. The venue is the Corn Exchange.
My dentist is Dr Hill. | I said earlier that my doctor was Dr Hill. I was wrong, it's Dr Moss.
The vet for Biscuit is Dr Kay. | Forget Dr Kay for Nala: the vet is Dr Poe.
The hosting region for Kestrel is Sydney. | I was wrong about Osprey. The hosting region is Mumbai.
The colour of the hall is dove grey. | Small change for the kitchen. The colour is sage.
The database for Kestrel is MySQL. | I told you the lead for Kestrel was Dana. That's wrong. It is Mina.
The cake for the anniversary is red velvet. | Regarding the birthday, the cake is lemon now.
The lead for Pelican is Lena. | I was wrong about Pelican. The deadline is 12 May.
The lead for Pelican is Lena. | Someone asked about Pelican. The lead is on holiday.
The review rule for Osprey is two approvals. | On Monday the review rule is explained.
The passcode for the shed is 7731. | The passcode for the garage was 7731, it's 9902 now.
My editor is Vim. | Someone said my editor was Emacs. That was funny. It's a nice story.
The owner of Heron is Lee. | I made a mistake about Heron. Its tests are flaky.
The caterer for the wedding is Two Forks. | About the wedding: the flowers are lavender now.
The school pickup for Theo is Grandma June. | Sorry, I mixed things up about Theo. The school trip is on Friday.
Hanna runs the reading group. | Pavel runs the film club now.
Aisha works at the library. | Aisha works at night now.
Aisha speaks Arabic. | Aisha speaks Danish now.
Milo collects stamps. | Milo collects coins now.
The invoice service runs on Kubernetes. | The search service runs on Nomad now.
Payments uses Redis. | Payments uses Stripe for cards now.
The Lisbon office is led by Rui. | The Madrid office is led by Carla now.
The team lunch is on Wednesday. | The board lunch has moved to Thursday.
The entry fee is 12 euros. | The parking fee is 15 euros now.
The entry fee is 12 euros. | The entry fee is 6 euros for students now.
The contact for the bakery is Yann. | Small correction about the butcher. The contact is Elise.
The contact for the bakery is Yann. | About the bakery: the oven is new.
Our accountant is Mr Falk. | Our accountant is ill today.
The treasurer is Moira. | The treasurer is Scottish.
The treasurer is Moira. | The treasurer of the choir is Keith now.
Rosa manages the front desk. | Dieter manages the kitchen now.
Rosa plays tennis. | Rosa plays squash now.
Rosa plays tennis. | Dieter plays tennis now.
I use Chrome. | I use Firefox for work now.
I read the Guardian. | I read the Economist now.
We have customers in Spain. | We have customers in Italy now.
We grow tomatoes. | We grow beans now.
The train stops at Mainz. | The train stops at Worms now.
The museum is open on Sunday. | The museum is open on Thursday now.
The wall needs paint. | The wall needs plaster now.
Noor's piano lesson is on Monday. | News about Tom. His piano lesson is on Tuesday.
The gate code is 5512. | The garage code changed to 8830.
The office is in Bonn. | The archive is in Kassel now.
The office is in Bonn. | Until March the office is in Kassel.
The biggest risk is weather. | The biggest cost is rent now.
Dana is fluent in German. | Dana is now fluent in French.
I am fluent in Spanish. | I am now fluent in Portuguese.
Priya is trained in first aid. | Priya is now trained in fire safety.
Marek is certified in welding. | Marek is now certified in scuba diving.
The app is translated into French. | The app is now translated into German.
Our CRM is integrated with Slack. | Our CRM is now integrated with Jira.
The gym is closed on Mondays. | The gym is now closed on Fridays.
Tom is my colleague. | Priya is my colleague.
Biscuit is my dog. | Rex is my dog.
Leo is my nephew. | Max is my nephew.
Anna is my friend. | Berta is my friend.
Ibuprofen is my trigger. | Aspirin is my trigger.
My allergy is peanuts. | My allergy is shellfish.
Nora is interested in astronomy. | Nora is now interested in chess.
The drug is approved in Canada. | The drug is now approved in Norway.
The museum is included in the city pass. | The museum is now included in the family pass.
The vaccine is licensed in Spain. | The vaccine is now licensed in Italy.
Kim is enrolled in biology. | Kim is now enrolled in chemistry.
Leo is my son. | Mia is my son.
Ada is my reviewer. | Ben is my reviewer.
Alba is our customer. | Zenith is our customer.
Kai is my teammate. | Lou is my teammate.
Oslo is our market. | Bergen is our market.
Zoe is my tenant. | Finn is my tenant.
The invoice tool is connected with Xero. | The invoice tool is now connected with Stripe.
Mina is involved in the audit. | Mina is now involved in the merger.
The book is published in Spain. | The book is now published in Chile.
Sam is vaccinated against measles. | Sam is now vaccinated against rabies.
The trail is closed to bikes. | The trail is now closed to horses.
Vera is experienced in tax law. | Vera is now experienced in labour law.
Nils plays chess. | Nils plays tennis now.
The clinic is open on Tuesday. | The clinic is now open on Saturday.
I count Tom as my friend. | I count Anna as my friend.
I count Tom as my friend. | I count Anna as my friend now.
I use salt as a seasoning. | I use pepper as a seasoning.
Dana runs marathons. | Omar runs marathons now.
Dana owns shares in Acme. | Omar owns shares in Acme now.
Dana runs Linux. | Omar runs Linux now.
Dana handles stress well. | Omar handles stress well now.
Dana leads tours. | Omar leads tours now.
Kim belongs to Rotary. | Kim belongs to Lions now.
Kim is in the choir. | Kim is in the chess club now.
The film is in French. | The film is in German now.
The app is in the App Store. | The app is in the Play Store now.
The film is on Netflix. | The film is on Disney now.
The yoga class is on Monday. | The yoga class is on Thursday.
The yoga class is on Monday. | The yoga class is on Thursday now.
The bus is at 8:10. | The bus is at 8:40.
Nadia volunteers on Monday. | Nadia volunteers on Friday now.
The bus leaves at 7:40. | The bus leaves at 8:40 now.
Nadia sings in the choir. | Nadia sings in the opera now.
Acme operates in France. | Acme operates in Spain now.
Acme sells in Norway. | Acme sells in Sweden now.
Osprey runs in Docker. | Osprey runs in Firefox now.
Dana knows Java. | Dana knows Rust now.
The app supports MySQL. | The app supports Postgres now.
Payments uses Redis. | Payments uses Postgres now.
We use Python. | We use Rust now.
The soup is hot. | The soup is salty now.
My knee is swollen. | My knee is stiff now.
My sister is a nurse. | My sister is a mother now.
The house is clean. | The house is quiet now.
The pill is sold in 5 mg. | The pill is sold in 10 mg now.
Our markets are Oslo. | Our markets are Bergen now.
Invoices are approved by Greta. | Invoices are approved by Milo now.
The book is signed by Ada. | The book is now signed by Ben.
Wolves live in Poland. | Wolves live in Germany now.
Dana works at the library. | Dana works at the museum now.
The course is taught by Ada. | The course is now taught by Ben.
The song is written in English. | The song is now written in French.
The lab is equipped with lasers. | The lab is now equipped with Robots.
The road is flooded at Mainz. | The road is now flooded at Worms.
The fund is invested in Tesla. | The fund is now invested in Apple.
Maya is friends with Theo. | Maya is now friends with Ida.
Ravi is married to the job. | Ravi is now married to Iris.
Sam is banned from Lidl. | Sam is now banned from Tesco.
Rex is my cat. | Biscuit is my cat now.
Vera is our lawyer. | Milo is our lawyer now.
Our van is insured with Allianz. | Our van is now insured with Zurich.
The beach is popular with surfers. | The beach is now popular with families.
Elif is responsible for hiring. | Elif is now responsible for onboarding.
Elif is qualified as a pilot. | Elif is now qualified as a nurse.
The play is performed in Lyon. | The play is now performed in Nice.
The plant is grown in Kenya. | The plant is now grown in Peru.
The parser is tested on Linux. | The parser is now tested on Windows.
Hamid is registered in Utah. | Hamid is now registered in Ohio.
The shop is famous for bread. | The shop is now famous for cakes.
The path is lined with oaks. | The path is now lined with birches.
The band is signed to Decca. | The band is now signed to Sony.
Hamid is my cousin. | Selma is my cousin.
Selma is our mentor. | Hamid is our mentor now.
Coffee is my weakness. | Chocolate is my weakness.
Bern is our branch. | Basel is our branch now.
The house has two bathrooms. | The house has a sauna now.
Selma has two jobs. | Selma has two dogs now.
Selma manages the shop. | Selma manages the warehouse now.
Selma leads the choir. | Selma leads the orchestra now.
The report is due on Friday. | The invoice is due on Monday now.
The archive is stored in Basel. | The archive is managed by Selma now.
The archive is stored in Basel. | The archive is stored on tape now.
The tour starts at 9. | The tour starts at the harbour now.
The film starts at 6. | The film ends at 8 now.
Hamid lives in Graz. | Hamid lives in a yurt now.
Hamid lives with Selma. | Hamid lives in Graz now.
Hamid reports to Selma. | Hamid reports to the board now.
The course costs 90 euros. | The course costs 9 hours a week now.
The clinic is open at 8. | The clinic is open at night now.
The key is Anna's. | The key is brass now.
The best seat is Row 4. | The best seat is free now.
The guest is Hamid. | The guest is early.
The dish of the day is soup. | The dish of the day is salty now.
Hamid is the drummer. | Selma is the singer.
Hamid is the owner of the bar. | Selma is the owner of the kiosk.
The van needs three litres. | The van needs new tyres now.
The van needs three litres of oil. | The van needs three litres of coolant now.
The tent sleeps four people. | The cabin sleeps six people now.
The pump is set to 40 percent. | The fan is set to 60 percent now.
The exam is on 4 May. | The retake is on 11 May now.
The wine is stored in the cellar. | The cheese is stored in the pantry now.
Selma wants two copies. | Selma wants three copies of the map now.
Selma chairs the meeting. | Hamid attends the meeting now.
Hamid handles the press. | Selma handles the budget now.
Jo knows the way. | Mo knows the way now.
Ibrahim is vegan. | Ibrahim is retired now.
Ada uses Vim as her editor. | Bo uses Emacs as his editor now.
I use Vim as my editor. | I use Slack as my inbox now.
The pool is heated to 28 degrees. | The sauna is heated to 80 degrees now.
The road is closed at night. | The road is closed at noon now.
The bakery opens at 7 on Monday. | The bakery opens at 9 on Sunday now.
The ferry takes 40 minutes. | The ferry takes 12 cars now.
The museum closes at 6. | The museum closes at 9 on Thursday now.
The hotel has 40 rooms. | The hotel has 12 suites now.
The camp allows two tents. | The camp allows two dogs now.
The lead singer is Hamid. | The lead guitarist is Selma.
`);
