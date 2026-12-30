/**
 * Sentences that say several things. `APART` marks in braces what joins two claims that can each be
 * read alone. `WHOLE` has those where a part alone would say something else, or nothing, by what
 * holds them together.
 */
export const APART = `
The owner of Beacon is Mina{, }the search engine is Solr.
Ticket 41 moved to Friday{, and }the Drumlin search engine is Solr.
The API is written in Go{ and }the worker is written in Rust.
Priya leads the mobile team{, and }Marcus leads the web team.
Our staging server is in Dublin{; }the production server is in Frankfurt.
I use Vim{ and }my sister uses Emacs.
The invoice is due on 3 May{ and }the deposit is due on 10 May.
My son is seven{ and }my daughter is four.
We deploy on Tuesdays{, and }we freeze the code on Thursdays.
The gate code is 4471{, }the alarm code is 9920{ and }the wifi password is heron.
Backups run every night{ and }the logs are kept for 30 days.
Dr Lee is my dentist{ and }Dr Moss is my doctor.
The lease ends in June{, and }the landlord is Mr Okafor.
Kestrel uses Postgres{, and }Falcon uses SQLite.
The kitchen is painted green{ and }the hall is painted white.
I am allergic to nuts{, and }my husband is allergic to shellfish.
The release manager is Dana{, but }the on-call engineer is Omar.
The bakery opens at six{ and }the café opens at eight.
We do not use Jenkins{, and }we do not use Travis.
All invoices go to Berta{; }all receipts go to Carl.
The budget is 40,000 euros{ and }the deadline is 1 September.
Nina moved to Porto{, and }Tom moved to Lyon.
The blue van is parked in bay 2{ and }the white van is parked in bay 7.
My editor is Neovim{, and }my shell is fish.
Our bank is Triodos{ and }our accountant is Ms Hall.
The tests run on Linux{, }the builds run on macOS{, and }the docs are built by hand.
The cat is called Miso{ and }the dog is called Rex.
The tram stops at Elm Street{, and }the bus stops at Oak Road.
Kestrel needs two approvals{ and }Falcon needs one approval.
The old logo was blue{, and }the new logo is orange.
The clinic is closed on Mondays{, and }the pharmacy is closed on Sundays.
The contract was signed in March{ and }the first payment was made in April.
I prefer tea{, and }Sam prefers coffee.
The piano was tuned last week{; }the organ was tuned in May.
The frontend team owns the design system{, and }the platform team owns the build.
Marta handles payroll{ and }Luis handles hiring.
The retry limit is five{, and }the timeout is 30 seconds.
We never store card numbers{, and }we always encrypt backups.
The printer is on the second floor{ and }the scanner is in room 12.
Room 4 is booked for Friday{ and }room 6 is free.
My flight lands at nine{, and }the train leaves at ten.
The default branch is main{, and }releases are tagged with a v.
The mortgage is with Nordea{ and }the car loan is with DNB.
Hannah is vegan{ and }Piet is coeliac.
The roses are pruned in March{, and }the hedge is cut in August.
The queue is RabbitMQ{, }the cache is Redis{, and }the database is MySQL.
Our CEO is Ines{ and }our CFO is Pavel.
Customer 12 is on the free plan{, and }customer 14 is on the team plan.
The spare key is under the pot{ and }the shed key is in the drawer.
The north wing was renovated in 2019{, but }the south wing was never renovated.
Rent is 900 euros{ and }parking is 60 euros.
You must sign the form{, and }you must bring an ID.
The API key lives in Vault{ and }the signing key lives in the HSM.
Ada teaches maths{, and }Grace teaches physics.
The sprint ends on Wednesday{, and }the demo is on Thursday.
The meeting is in Room 9{ and }lunch is in the garden.
My passport expires in 2027{, and }my visa expires in 2026.
The choir meets on Mondays{; }the band meets on Fridays.
Billing runs on Java{, and }search runs on Elasticsearch.
Omar approved the budget{, and }Dana rejected the timeline.
The pump was replaced in May{ and }the filter was cleaned in June.
The house has three bedrooms{, and }the garage has room for two cars.
The wine is from Rioja{, and }the cheese is from Gouda.
Our office is on Pine Street{, and }our warehouse is at the harbour.
I was born in Ghent{, and }my wife was born in Turin.
The CLI is called kes{, and }the daemon is called kesd.
Version 3 dropped Python 3.8{, and }version 4 dropped Python 3.9.
The gym costs 30 euros a month{ and }the pool costs 5 euros a visit.
The first draft was rejected{, and }the second draft was accepted.
The heating is gas{; }the stove is electric.
Tickets are tracked in Linear{, and }incidents are tracked in PagerDuty.
The lead for search is Dana{, and }the lead for billing is Theo.
The museum is free on Sundays{, and }the zoo is free for children.
Chapter 3 is finished{, and }chapter 4 is with the editor.
The password policy requires 12 characters{, and }the session policy requires a new login each day.
The server has 64 GB of memory{ and }the laptop has 16 GB.
We sold the red bike{ and }we bought a blue bike.
The parser is fast{, but }the linker is slow.
Mum likes lilies{ and }Dad likes tulips.
The bridge is closed{, and }the ferry runs every hour.
Falcon is written in Go{, and }Kestrel was rewritten in Rust last year.
The bakery on Rue Cler closed for good{, and }the florist next door is still open.
Grandma turned ninety in May{ and }Grandpa turned ninety-two in July.
The invoices live in Xero{ and }the contracts live in Dropbox.
Our Monday standup starts at 9:15{, and }our retro starts at 16:00.
Lena speaks Polish{ and }Marek speaks Czech.
The roof was repaired{, but }the gutters are still blocked.
The search index holds 2 million rows{, and }the archive holds 40 million rows.
Flour is in the blue tin{ and }sugar is in the red tin.
The staging database is Postgres 15{; }the production database is Postgres 16.
Sven quit in January{, and }Aiko joined in February.
The rehearsal is at seven{, and }the concert is at nine.
You need a visa for Vietnam{, and }you need a permit for Bhutan.
The Berlin office has 40 people{ and }the Madrid office has 12 people.
Hugo plays the cello{ and }Ines plays the oboe.
The front tyre is flat{ and }the rear brake is worn.
We pay suppliers after 30 days{, and }we pay freelancers after 14 days.
The export job failed{, and }the import job succeeded.
My locker is number 88{ and }my badge is number 1204.
Auth is handled by Keycloak{, }mail is handled by Postmark{, and }payments are handled by Stripe.
The left lift is broken{, but }the right lift works fine.
Paul drives a Volvo{ and }Mia drives a Fiat.
The exam lasts three hours{, and }the interview lasts 20 minutes.
The garden faces south{ and }the balcony faces north.
The frontend repo is archived{, and }the backend repo is active.
Nadia is the treasurer{ and }Colm is the secretary.
The soup contains celery{, and }the bread contains sesame.
Falcon ships weekly{, and }Kestrel ships monthly.
The deposit was paid by card{, and }the balance was paid in cash.
The ground floor is let to a dentist{ and }the first floor is let to an architect.
I grew up in Leeds{ and }my brother grew up in York.
The old router is in the attic{, and }the new router is in the hall.
Users in France see euros{, and }users in Japan see yen.
The blue line runs until midnight{, and }the red line runs all night.
Anya is on leave{, and }Boris is on call.
The rent went up{ and }the heating bill went down.
The keynote is in Hall A{; }the workshops are in Hall C.
Leo takes sugar{, }Max takes milk{ and }Zoe takes nothing.
Phase one is done{, and }phase two is blocked.
The car is insured with Allianz{ and }the house is insured with AXA.
The Oslo flat is rented to a student{, and }the Bergen flat is empty.
Jonas handles refunds{ and }Petra handles returns.
The nightly job starts at 02:00{, and }the weekly job starts at 04:00.
My grandmother is from Riga{ and }my grandfather is from Vilnius.
The mobile app needs Android 12{, and }the desktop app needs Windows 11.
Physio is on Thursday{ and }the dentist is on Friday.
The marketing site runs on Hugo{; }the docs site runs on Docusaurus.
Our main supplier is Hartmann{, and }our backup supplier is Delacroix.
The red folder holds the invoices{ and }the blue folder holds the receipts.
Elif wrote the parser{, and }Noor wrote the printer.
The landlord pays the water bill{, but }we pay the electricity bill.
The bus costs two pounds{ and }the train costs nine pounds.
Staging uses fake cards{, and }production uses real cards.
The upstairs shower leaks{, and }the downstairs shower works well.
The kids are in Rome{, and }the dog is with my parents.
Helsinki owns search{, and }Lisbon owns payments.
We ship on Mondays{ and }we invoice on Fridays.
The tomatoes were planted in April{, and }the beans were planted in May.
Invoice 204 was paid{, and }invoice 205 is overdue.
The CTO left in June{, and }the new CTO is Farah.
Sam is lactose intolerant{ and }Kit is allergic to eggs.
The spec is frozen{, but }the tests are still in review.
Priority one is latency{, and }priority two is cost.
The upstream repo is on GitLab{ and }our fork is on GitHub.
Tanya coaches the under-12s{, and }Ravi coaches the under-15s.
The boiler was serviced in October{; }the chimney was swept in November.
Desk 5 is free{ and }desk 6 is taken.
The licence is MIT{, and }the logo is a trademark of the foundation.
The hotel is on the beach{, and }the restaurant is in the old town.
Room service ends at eleven{ and }the bar closes at one.
`;

export const WHOLE: Record<string, string> = {
  'a part leans on the one before it': `
The migration finished and then Lee left.
We missed the deadline, so we moved the launch to May.
The server was old and it crashed twice.
Priya leads the mobile team and her deputy is Sam.
The cache is Redis and it runs on port 6380.
I bought a bike and I love it.
The build broke, and that is why we rolled back.
We have a staging box, and the box is in Dublin.
The printer jammed, and this happens every week.
Kestrel is in Go and its worker is in Rust.
The lab found a leak, and the leak is in the roof.
The plan was approved and therefore the hiring is open.
One key is in the drawer and the other is in the shed.
Some tests are slow and others are flaky.
The API is in Go and the worker is too.`,
  'a reason': `
The API is in Go because the team knows Go and the tooling is good.
We chose Postgres since the data is relational and the team knows SQL.
The gate is locked because the lock was replaced and the key is lost.
The index is rebuilt every night, because the data is stale and the queries are slow.
The office is closed so that the painters can work and the floor can dry.
As the road is closed and the bridge is out, deliveries are late.`,
  'a list': `
We use Redis, Postgres and Kafka.
Ann and Bob lead the mobile team.
I like the tea and the biscuits.
The cups, the plates and the bowls are in the loft.
The store sells maps and old books from Oslo.
Kestrel supports Linux, macOS and Windows.
The recipe needs flour, eggs and two cups of milk.
Our colours are blue and white.
Smith and Sons is our supplier.
The API and the worker are in Go and Rust respectively.`,
  'one subject': `
Ann runs the lab and teaches chemistry.
The worker reads the queue and writes to Postgres.
Rex barks at night and chews shoes.
The parser was slow and is now fast.
I moved to Oslo and bought a flat.
Dana reviews the code and merges it.
The team meets on Mondays and ships on Fridays.
The old mill was sold and was never used much.
Omar opened the ticket and closed the ticket in May.`,
  'a condition': `
If the load is high, the queue grows and the workers restart.
When the door is open the light is on and the fan is off.
Unless the key is rotated, the login fails and the job stops.
Should the power fail, the pump stops and the alarm rings.
The alarm rings if the door is open and the light is off.
Once the contract is signed, the deposit is due and the room is ours.
Press the button and the door opens.
Miss one payment and the loan is cancelled.`,
  'a quotation': `
The sign says "the gate is closed and the dog is loose".
Her rule is "the work is done and the desk is clean".
The note reads: the gate is closed and the dog is loose.
The error was 'the disk is full and the queue is stuck'.`,
  'a report': `
According to ticket 27, the API is in Go and the worker is in Rust.
Dana says the budget is 40,000 and the deadline is May.
Lee told me the lab is closed and the keys are gone.
Rumour has it the firm is sold and the office is moving.`,
  'a doubt, a plan or a question': `
I think the lead is Ann and the deputy is Bob.
Maybe the gym is closed and the pool is open.
The lead might be Ann and the deputy might be Bob.
Is the API in Go and is the worker in Rust?
Do you know that the lab is closed and the keys are gone?
We will move the API to Go and the worker will move to Rust.`,
  'a pair': `
Either the key is wrong or the lock is broken, and the door is shut.
Not only is the API slow, but also the worker is down.
The API is not only slow but also unsafe.
Neither the lab is open nor the library is open.
Both the lab is closed and the library is closed.
The more the queue grows, the slower the worker is.`,
  'a frame around both': `
On Fridays the office is closed and the phones are off.
In staging, the cache is off and the logs are verbose.
Yesterday Ann was in Oslo and Bob was in Rome.
Until June the pool is closed and the gym is open.
Last year the rent was 800 and the deposit was 900.
For EU customers the data is in Dublin and the backups are in Frankfurt.
Normally the gate is open and the lights are on.
During the audit the repo is frozen and the deploys are off.
The pool is closed and the gym is closed until June.
The lab is locked and the lights are off on Sundays.
Locally the API runs in Docker and the worker runs in tmux.`,
  'another clause around both': `
It is not true that the API is in Go and the worker is in Rust.
There is no rule that the door is locked and the light is off.
We agreed that the API is in Go and the worker is in Rust.
The plan is that the lab is closed and the library is open.
Make sure the door is locked and the light is off.
I am glad the test is over and the marks are in.
The problem is that the disk is full and the queue is stuck.
I hate that the app is slow and the docs are wrong.
Decision: the API is in Go and the worker is in Rust.
The server that hosts the API and the wiki is in Dublin.
Ann, who leads the mobile team and whose deputy is Bob, is out.`,
  'any of these, written after the rules were': `
The kettle broke and we ordered a new one.
Sara found the bug and the fix is hers.
The intern left the door open and the cat escaped.
My brother lives with a nurse and the nurse is from Cork.
The museum has a café and the café is overpriced.
At night the doors are locked and the cameras are on.
For guests, breakfast is free and parking is free.
Under the old contract the fee was 5 percent and the notice period was a month.
Apart from Tim, the team is remote and the office is empty.
The recipe says the oven is hot and the tin is greased.
Mira wrote that the venue is booked and the band is paid.
Officially the shop is closed and the staff are on holiday.
The heating is off and the windows are shut during the renovation.
The library is quiet and the café is busy on Saturdays.
Parking is free and the pool is open for guests.
The first is a dentist and the second is a pilot.
We finally chose the flowers, and the new one is lavender.
Two rooms are free and one is taken.
Tom has a dog and Ana has one too.
Kim cooks and the others wash up.
The flight was late and as a result the connection was missed.
Ben is tall and thin.
The flat is small, bright and close to the station.
The company makes doors and windows for schools.
Ruth chairs the board and the audit committee.
We store photos and videos in S3.
Salt and pepper are on the table.
Marks and Spencer is closed.
I met Lou in Rome and Sam in Paris.
Lou is in Rome and Sam in Paris.
Provided the weather holds, the picnic is on and the grill is ours.
Turn the key and the engine starts.
Assume the disk is full and the queue is stuck.
Suppose the server is down and the backup is old.
It turned out the lamp was broken and the fuse was fine.
Everyone knows the bridge is closed and the tunnel is slow.
Nobody told me the shop was closed and the train was cancelled.
The rumour that the plant is closing and the town is dying is false.
In the film the butler is guilty and the maid is innocent.
In my dream the house was blue and the car was gold.
Only when asked does the system log and the operator respond.
I used to believe the earth was flat and the moon was cheese.
The contract is void and the deposit is lost if we cancel.
The wall is painted and the floor is sanded, as agreed with Joe.
The lights are on and the doors are open, according to Joe.
The API is stable and the docs are complete, I think.
The gym is closed and the sauna is closed, apparently.
We assume the vendor is honest and the price is fair.
The test checks that the user exists and the token is valid.
The nurse called and the doctor wants more tests before Friday.
The kitchen is closed and the bar is closed for the winter.
A man called and the man left no name.
The deal fell through and the reason is the price.
Ola runs the shop and her brother runs the till.
Our tenant is late and the reminder was ignored, which is odd.
The parcels and the letters go to the front desk.
Red and green are the team colours.
Lila sings and dances.
Gin and tonic is my usual order.
She quit and the project is dead.
In winter the pass is closed and the lift is off.
With the new plan, calls are free and texts are free.
After the merger the brand is gone and the staff are in Leeds.
By law the exit is clear and the alarm is tested.
It is a pity the shop is closed and the owner is ill.
The doctor thinks the scan is clean and the pain is muscular.
Per the contract the fee is fixed and the term is a year.
Only the manager knows the code and the owner has the key.
Imagine the budget is cut and the team is halved.
Were the budget cut, the team would shrink and the office would close.
The shop sells bread and the best buns in town.
Email the client and the lawyer.
Ask Tim and the answer is always no.
The house, the barn and the well are ours.
Every key has a tag and every tag is numbered.
The lamp flickers and the reason is the wiring.
One twin is tall and one twin is short.
The bike is mine and the helmet is as well.
The screen went black and the same happened to Ana.`,
};
