# Jev perturbed-address eval 2026-12-15

| metric | value |
| --- | --- |
| n | 179 |
| skips | 21 |
| accuracy | 0.8883 |
| wrong_pick_rate | 0.0223 |
| none_rate | 0.0894 |
| errors | 0 |
| input_tokens | 237628 |
| cost_usd | 0.009980 |

n is the number of Jev calls.
Skips are companies that still exact-matched after 3 tries.
Accuracy is the share of calls that picked the silver UARN.
Wrong-pick rate is the share that picked a different UARN.
None rate is the share that chose none.
Cost is 0.042 USD per million input tokens.

| choice_p | accepted_share | precision | wrong_accepted |
| --- | --- | --- | --- |
| 0.50 | 0.8603 | 0.9870 | 2 |
| 0.60 | 0.8101 | 0.9931 | 1 |
| 0.70 | 0.7654 | 0.9927 | 1 |
| 0.80 | 0.6369 | 1.0000 | 0 |
| 0.90 | 0.4637 | 1.0000 | 0 |
| 0.95 | 0.3240 | 1.0000 | 0 |

Accepted means a picked premises whose choice_p is at or above the cut.
None is not accepted.
Precision is correct divided by accepted.

| group | trading_here_p mean |
| --- | --- |
| correct | 0.7042 |
| wrong | 0.7025 |

| original | perturbed | picked | p |
| --- | --- | --- | --- |
| 500 WHITE HART LANE, LONDON | WHITE HART Ln 500 | UNIT 2 500, WHITE HART LANE, LONDON | 0.9 |
| 500 WHITE HART LANE, LONDON | 500 White Hart Ln, London | UNIT 2 500, WHITE HART LANE, LONDON | 0.94 |
| 450 BATH ROAD, WEST DRAYTON | Shop 450 BATH Rd, WEST DRAYTON | SUITE G02 GND FLR ABBEY BUSINESS CENTRE 450, BATH ROAD, WEST DRAYTON | 0.59 |
| 39 FALCON ROAD, LONDON | Shop FALCON ROAD 39 | 39, FALCON ROAD, LONDON | 0.99 |
| 141 FINCHLEY ROAD, LONDON | 141 FINCHLEY Rd | BST & GND FS 141, FINCHLEY ROAD, LONDON | 0.96 |

Sampled exact-match companies with seed 7.
The company address sent to Jev was the perturbed string.
Candidate lists and question text were the production request.
Model was jev-latest.
