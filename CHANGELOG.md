# Changelog

## [14.31.1](https://github.com/The-Vibe-Company/armada/compare/v14.31.0...v14.31.1) (2027-01-01)


### Bug Fixes

* **dashboard:** retain active turn diagnostics after an unrelated lost reply ([#5099](https://github.com/The-Vibe-Company/armada/issues/5099)) ([75db6eb](https://github.com/The-Vibe-Company/armada/commit/75db6eb659f8fd36b24170fd05683634e0fe45d4))
* **logging:** distinguish a deferred resume from a failed provider call ([#5097](https://github.com/The-Vibe-Company/armada/issues/5097)) ([d0e3317](https://github.com/The-Vibe-Company/armada/commit/d0e3317d7990f1dd9179048c62a4ef0ef6deeb29))
* **mcp-server:** bind report admission logs to confirmed SQL transactions ([#5102](https://github.com/The-Vibe-Company/armada/issues/5102)) ([79a783e](https://github.com/The-Vibe-Company/armada/commit/79a783ed2c202ac429dd239a49556184e663252d))
* **mcp-server:** preserve webhook decisions between legacy command batches ([#5103](https://github.com/The-Vibe-Company/armada/issues/5103)) ([15962c9](https://github.com/The-Vibe-Company/armada/commit/15962c9c2df02b11f84ecbb5227ffd849bd4d146))
* **mcp-server:** retain webhook prompt decisions through history expiry ([#5101](https://github.com/The-Vibe-Company/armada/issues/5101)) ([9e15eb1](https://github.com/The-Vibe-Company/armada/commit/9e15eb1f6a34f295929275d1566d72995962d816))
* **provider-boat:** reject contradictory stop acknowledgements ([#5096](https://github.com/The-Vibe-Company/armada/issues/5096)) ([a15121b](https://github.com/The-Vibe-Company/armada/commit/a15121b55549a13df9f0c4a2d9273e08f133a709))

## [14.31.0](https://github.com/The-Vibe-Company/armada/compare/v14.30.0...v14.31.0) (2027-01-01)


### Features

* **mcp-server:** correlate accepted operations with worker outcomes ([#5000](https://github.com/The-Vibe-Company/armada/issues/5000)) ([9e7b05e](https://github.com/The-Vibe-Company/armada/commit/9e7b05e06e10c8b968132081eaaf80ed68a5303d))


### Bug Fixes

* **cli:** confirm prompt and steer receipts against the shared contract ([#5038](https://github.com/The-Vibe-Company/armada/issues/5038)) ([cd89351](https://github.com/The-Vibe-Company/armada/commit/cd89351e058edd6608fd995bc59c99402aa6a9aa))
* **core:** count accepted runtime work until terminal evidence ([#5049](https://github.com/The-Vibe-Company/armada/issues/5049)) ([41de86f](https://github.com/The-Vibe-Company/armada/commit/41de86fe8b2151b879d777021afa8741182093d3))
* **core:** prefer typed template causes over wrapper messages ([#5036](https://github.com/The-Vibe-Company/armada/issues/5036)) ([96d82a2](https://github.com/The-Vibe-Company/armada/commit/96d82a2ecc0341dfcd5274bba12534de6d3bd038))
* **dashboard:** confirm sends with the shared receipt schema ([#5009](https://github.com/The-Vibe-Company/armada/issues/5009)) ([b748975](https://github.com/The-Vibe-Company/armada/commit/b748975ae97eef958a6e8a213099d06d19b5a9f3))
* **dashboard:** explain borrowed credit refusals on Docker hosts ([#5055](https://github.com/The-Vibe-Company/armada/issues/5055)) ([8807f89](https://github.com/The-Vibe-Company/armada/commit/8807f89e8b668d6753bac394871bf616b8514a05))
* **dashboard:** preserve retry identity until delivery is confirmed ([#5061](https://github.com/The-Vibe-Company/armada/issues/5061)) ([0841207](https://github.com/The-Vibe-Company/armada/commit/08412075082468c8fa7d00291fd89fd6f52b3d85))
* **dashboard:** reconcile ambiguous Docker sends against public receipts ([#5083](https://github.com/The-Vibe-Company/armada/issues/5083)) ([3b93636](https://github.com/The-Vibe-Company/armada/commit/3b93636e04e4d530c099094765f978a40293830f))
* **dashboard:** reconcile confirmed history with visible turn evidence ([#5048](https://github.com/The-Vibe-Company/armada/issues/5048)) ([70aa313](https://github.com/The-Vibe-Company/armada/commit/70aa31350bb8b26add8991a183b7c39825e8bcbd))
* **dashboard:** release terminal send identities without replaying uncertain work ([#5074](https://github.com/The-Vibe-Company/armada/issues/5074)) ([e3acf89](https://github.com/The-Vibe-Company/armada/commit/e3acf89f480af45b1546284554592c23a81f4492))
* **dashboard:** replay snapshot launches by submission identity ([#5013](https://github.com/The-Vibe-Company/armada/issues/5013)) ([faaaa9e](https://github.com/The-Vibe-Company/armada/commit/faaaa9e96f130f3deead03dbdb407d96badb5cfb))
* **dashboard:** retire uncertain send keys on confirmed conversation events ([#5043](https://github.com/The-Vibe-Company/armada/issues/5043)) ([a17a2e9](https://github.com/The-Vibe-Company/armada/commit/a17a2e91cf6accc2ff6153f1c63c1f0f6990bb92))
* **db:** retain staged stop transfers through failed settlement ([#5082](https://github.com/The-Vibe-Company/armada/issues/5082)) ([2df8e24](https://github.com/The-Vibe-Company/armada/commit/2df8e24382aaf840a824586f5f18ad6d0c22ee6b))
* **mcp-server:** bind report admissions to the committing transaction ([#5059](https://github.com/The-Vibe-Company/armada/issues/5059)) ([03a76bd](https://github.com/The-Vibe-Company/armada/commit/03a76bdaa859f351fc76caa1d525225807828e54))
* **mcp-server:** bound disputed Modal stop reconciliation ([#5060](https://github.com/The-Vibe-Company/armada/issues/5060)) ([81b8a2f](https://github.com/The-Vibe-Company/armada/commit/81b8a2fec030d55c897f5cb69a5cd801567b8ce5))
* **mcp-server:** confirm worker outcomes across generation handoffs and rollback ([#5040](https://github.com/The-Vibe-Company/armada/issues/5040)) ([0f4c441](https://github.com/The-Vibe-Company/armada/commit/0f4c441dfbcfc44afdd77fcd52276a79b5172b10))
* **mcp-server:** correlate trigger-backed jobs after commit ([#5041](https://github.com/The-Vibe-Company/armada/issues/5041)) ([8912d8c](https://github.com/The-Vibe-Company/armada/commit/8912d8c164a4ddb7cbf8289101b6e429b8ee0160))
* **mcp-server:** honor authorized backing stops and host expiry receipts ([#5033](https://github.com/The-Vibe-Company/armada/issues/5033)) ([242c0d9](https://github.com/The-Vibe-Company/armada/commit/242c0d9c9fce506cf6c452b0a73cf5aaae60b4ec))
* **mcp-server:** isolate job preparation failures ([#4977](https://github.com/The-Vibe-Company/armada/issues/4977)) ([c5513c2](https://github.com/The-Vibe-Company/armada/commit/c5513c25bb3a9c53fab9f3ee05aa340448abf551))
* **mcp-server:** meter only eligible work across launch requeues and stops ([#5067](https://github.com/The-Vibe-Company/armada/issues/5067)) ([32289f4](https://github.com/The-Vibe-Company/armada/commit/32289f47cd1333a0031d5e4ab8e53786aaf8e2ab))
* **mcp-server:** preserve approved credit grants across launch checks ([#5020](https://github.com/The-Vibe-Company/armada/issues/5020)) ([fd495bb](https://github.com/The-Vibe-Company/armada/commit/fd495bb5384361b516cbf80437ca93586a75f82d))
* **mcp-server:** preserve cleanup after a transient machine observation ([#5028](https://github.com/The-Vibe-Company/armada/issues/5028)) ([8bb9a02](https://github.com/The-Vibe-Company/armada/commit/8bb9a02cfd42e676805a5c1111e4691cc8ab39fb))
* **mcp-server:** preserve Docker launch delivery after account refusal ([#5052](https://github.com/The-Vibe-Company/armada/issues/5052)) ([d81d117](https://github.com/The-Vibe-Company/armada/commit/d81d1170fdac12ff6c27435ca05f5ff8700f094b))
* **mcp-server:** preserve Docker webhook IDs across retained resume and rebind ([#5093](https://github.com/The-Vibe-Company/armada/issues/5093)) ([07f03ee](https://github.com/The-Vibe-Company/armada/commit/07f03eea74264b081003af0d42fb98290e1d4411))
* **mcp-server:** preserve first turn ownership through exhausted claims ([#5063](https://github.com/The-Vibe-Company/armada/issues/5063)) ([0512927](https://github.com/The-Vibe-Company/armada/commit/05129278ed5351367abba2bbd8dcb1fbe1a97b5e))
* **mcp-server:** preserve historical turn identity across stop and resume ([#5088](https://github.com/The-Vibe-Company/armada/issues/5088)) ([3418d14](https://github.com/The-Vibe-Company/armada/commit/3418d14b859ba1a457752d81c5f8fc605cbe79b8))
* **mcp-server:** preserve request outcomes when logging fails ([#4980](https://github.com/The-Vibe-Company/armada/issues/4980)) ([bcf1f4e](https://github.com/The-Vibe-Company/armada/commit/bcf1f4ee2e8ad8ffeee6ecadf5c042f3c35d2423))
* **mcp-server:** preserve retained launch retries and actor lock order ([#5079](https://github.com/The-Vibe-Company/armada/issues/5079)) ([5f04f59](https://github.com/The-Vibe-Company/armada/commit/5f04f594ffc4f5c5d933424142542f57ea87992e))
* **mcp-server:** preserve staged stop output until recovery publishes ([#5071](https://github.com/The-Vibe-Company/armada/issues/5071)) ([f535982](https://github.com/The-Vibe-Company/armada/commit/f535982d629df4b002af0dd0ab7278574866fe96))
* **mcp-server:** preserve the dispatch window for a disputed stop ([#5080](https://github.com/The-Vibe-Company/armada/issues/5080)) ([6af9d98](https://github.com/The-Vibe-Company/armada/commit/6af9d98019a543c7db4bee681c90e741bc052ab3))
* **mcp-server:** preserve unresolved volume ownership across launch takeover ([#5070](https://github.com/The-Vibe-Company/armada/issues/5070)) ([c0991b7](https://github.com/The-Vibe-Company/armada/commit/c0991b7b11caa5609459afbb584be453d5364567))
* **mcp-server:** reconcile accepted turns after an actor role change ([#5017](https://github.com/The-Vibe-Company/armada/issues/5017)) ([5be8f97](https://github.com/The-Vibe-Company/armada/commit/5be8f97b358b3f82279852ff0d03e9aac7b104e3))
* **mcp-server:** reconcile archived actors during durable launch ([#5025](https://github.com/The-Vibe-Company/armada/issues/5025)) ([ef7ad9f](https://github.com/The-Vibe-Company/armada/commit/ef7ad9fe82613b5f70aa711bbf48e95d6dde0668))
* **mcp-server:** reconcile contested turn receipts without losing capacity ([#5050](https://github.com/The-Vibe-Company/armada/issues/5050)) ([cd9cd1a](https://github.com/The-Vibe-Company/armada/commit/cd9cd1ac13395dd4d3902d6adb33f176728177ef))
* **mcp-server:** reconcile durable late turn receipts across deployments ([#5084](https://github.com/The-Vibe-Company/armada/issues/5084)) ([c6ec73c](https://github.com/The-Vibe-Company/armada/commit/c6ec73c0fb0ac607389e301d13a7081ec04bf3a5))
* **mcp-server:** reject borrowed credit before ordinary launch admission ([#5046](https://github.com/The-Vibe-Company/armada/issues/5046)) ([a8b397c](https://github.com/The-Vibe-Company/armada/commit/a8b397c207ea0cb130efe8d580d69e27bee56fb7))
* **mcp-server:** report reconciled jobs and interrupted claims accurately ([#5034](https://github.com/The-Vibe-Company/armada/issues/5034)) ([0506f3b](https://github.com/The-Vibe-Company/armada/commit/0506f3b9105716b540052ca0cc1d6ea0c19438f1))
* **mcp-server:** retain captured output through disputed stop ownership ([#5042](https://github.com/The-Vibe-Company/armada/issues/5042)) ([40ad717](https://github.com/The-Vibe-Company/armada/commit/40ad7172495cc39dfd5b6308f3b2d22a119c7eca))
* **mcp-server:** retain ownership of unsettled durable volume requests ([#5058](https://github.com/The-Vibe-Company/armada/issues/5058)) ([a90ac9d](https://github.com/The-Vibe-Company/armada/commit/a90ac9dbb18695c23270a94b0ae2f75bae703efa))
* **mcp-server:** retain queued successors through predecessor recovery ([#5078](https://github.com/The-Vibe-Company/armada/issues/5078)) ([f13253d](https://github.com/The-Vibe-Company/armada/commit/f13253d8ca2c3a2dcd190ea367f7a359a98e736f))
* **mcp-server:** retain webhook identity through account changes and dispatch retirement ([#5091](https://github.com/The-Vibe-Company/armada/issues/5091)) ([58ca3da](https://github.com/The-Vibe-Company/armada/commit/58ca3daf49d7716145df99ae83f280c129959dd4))
* **mcp-server:** serialize ordinary enrolment before locking the sandbox ([#5054](https://github.com/The-Vibe-Company/armada/issues/5054)) ([5120b23](https://github.com/The-Vibe-Company/armada/commit/5120b2304aef3dff7f7a78f9e9aea954c2262a55))
* **mcp-server:** settle confirmed resume startup failures ([#5024](https://github.com/The-Vibe-Company/armada/issues/5024)) ([58c3e14](https://github.com/The-Vibe-Company/armada/commit/58c3e14ab1d373b249bd357e22ef93e431685e30))
* **provider-boat:** distinguish archive attempts from confirmed retention ([#5053](https://github.com/The-Vibe-Company/armada/issues/5053)) ([5c7e57f](https://github.com/The-Vibe-Company/armada/commit/5c7e57f09a69cf1f5bfa69da4f878d9442b33bb0))
* **provider-boat:** require consistent evidence for stop diagnostics ([#5068](https://github.com/The-Vibe-Company/armada/issues/5068)) ([40d3752](https://github.com/The-Vibe-Company/armada/commit/40d3752bcdeaea1090d602ebb612d1fb687407d1))
* **provider-modal:** share the original allocation intent with stop readers ([#5031](https://github.com/The-Vibe-Company/armada/issues/5031)) ([345420b](https://github.com/The-Vibe-Company/armada/commit/345420bd4d6d7b698ac6e0826aea2bf5dce1f3b9))
* **sdk:** validate send receipts before reporting success ([#5008](https://github.com/The-Vibe-Company/armada/issues/5008)) ([46e6149](https://github.com/The-Vibe-Company/armada/commit/46e61498bffb7c6d54e6bf6a409d91c02a013d44))


### Performance Improvements

* **dashboard:** bound the authorized last-turn read ([#5015](https://github.com/The-Vibe-Company/armada/issues/5015)) ([8fa8ef3](https://github.com/The-Vibe-Company/armada/commit/8fa8ef3597506ea87f91756ec283ed97c32c6295))

## [14.30.0](https://github.com/The-Vibe-Company/armada/compare/v14.29.4...v14.30.0) (2026-12-28)


### Features

* **agent-runtime:** record repository execution phase durations ([#4942](https://github.com/The-Vibe-Company/armada/issues/4942)) ([b23dec7](https://github.com/The-Vibe-Company/armada/commit/b23dec77985b47fd1c403c4240959f4409e641d3))
* **mcp-server:** log verified repository phase durations ([#4940](https://github.com/The-Vibe-Company/armada/issues/4940)) ([52a818a](https://github.com/The-Vibe-Company/armada/commit/52a818abd7d986d00feb0ea10ca48d7d34ad7eb2))


### Bug Fixes

* **dashboard:** prevent direct input on durable Docker sandboxes ([#4948](https://github.com/The-Vibe-Company/armada/issues/4948)) ([5b8ee1c](https://github.com/The-Vibe-Company/armada/commit/5b8ee1c10d88f1b83877640074b55a074cea5130))
* **mcp-server:** keep live durable Docker backings unsettled ([#4945](https://github.com/The-Vibe-Company/armada/issues/4945)) ([65a52ea](https://github.com/The-Vibe-Company/armada/commit/65a52eaeacf568e4cebf48c2909b591e0fa8c352))
* **mcp-server:** respect setup state without a runtime job reader ([#4944](https://github.com/The-Vibe-Company/armada/issues/4944)) ([1b74443](https://github.com/The-Vibe-Company/armada/commit/1b7444311579402e42fa9bef5e439ce154c624fe))

## [14.29.4](https://github.com/The-Vibe-Company/armada/compare/v14.29.3...v14.29.4) (2026-12-28)


### Bug Fixes

* **mcp-server:** preserve public setup status on early timeouts ([#4937](https://github.com/The-Vibe-Company/armada/issues/4937)) ([4ee7ad6](https://github.com/The-Vibe-Company/armada/commit/4ee7ad6290592a69623162404fcf169aaa496ce2))
* **server:** keep enrolment open past the runtime deadline ([#4938](https://github.com/The-Vibe-Company/armada/issues/4938)) ([6f496ff](https://github.com/The-Vibe-Company/armada/commit/6f496ff45aa8f78fa2950500f3ffc568658865a1))

## [14.29.3](https://github.com/The-Vibe-Company/armada/compare/v14.29.2...v14.29.3) (2026-12-28)


### Bug Fixes

* **agent-runtime:** bound enrolment through full response receipt ([#4936](https://github.com/The-Vibe-Company/armada/issues/4936)) ([04f3047](https://github.com/The-Vibe-Company/armada/commit/04f3047d7a3a5c2fe078d2ac747ffffa3f65a14f))
* **release:** recover the 14.29.2 jobs index online ([#4932](https://github.com/The-Vibe-Company/armada/issues/4932)) ([4b86968](https://github.com/The-Vibe-Company/armada/commit/4b8696838745833ee5ae43f44aab509a8d1c4c6f))

## [14.29.2](https://github.com/The-Vibe-Company/armada/compare/v14.29.1...v14.29.2) (2026-12-27)


### Bug Fixes

* **server:** keep the initial runtime enrolment response open through the client deadline ([#4928](https://github.com/The-Vibe-Company/armada/issues/4928)) ([aa4f0d4](https://github.com/The-Vibe-Company/armada/commit/aa4f0d41bb7292658e08886f462797bc7e922fca))


### Performance Improvements

* **db:** index sandbox job lookups for completed launches ([#4927](https://github.com/The-Vibe-Company/armada/issues/4927)) ([600c2fa](https://github.com/The-Vibe-Company/armada/commit/600c2fa8d7fd5d34808e9dcdea56077917bb6897))

## [14.29.1](https://github.com/The-Vibe-Company/armada/compare/v14.29.0...v14.29.1) (2026-12-27)


### Bug Fixes

* **dashboard:** restore an untouched draft after a refused steer ([#4924](https://github.com/The-Vibe-Company/armada/issues/4924)) ([841f150](https://github.com/The-Vibe-Company/armada/commit/841f150b83f1898528f9ccefe9207ac1db64ccd7))
* **release:** verify original evidence for carried jobs ([#4920](https://github.com/The-Vibe-Company/armada/issues/4920)) ([4411b7d](https://github.com/The-Vibe-Company/armada/commit/4411b7ddd120c4b4ae5a2ee01a208f4fe0a2270c))
* **server:** lock durable account reservations before runtime enrolment ([#4923](https://github.com/The-Vibe-Company/armada/issues/4923)) ([e34f84f](https://github.com/The-Vibe-Company/armada/commit/e34f84f476ab39c64473210e45456474ee7c01f7))
* **server:** recover undelivered durable alarms after launch failure ([#4925](https://github.com/The-Vibe-Company/armada/issues/4925)) ([c0501c4](https://github.com/The-Vibe-Company/armada/commit/c0501c44001e4b7cfa629bedb92425c0633501d1))
* **server:** refuse steering without a recorded conversation ([#4922](https://github.com/The-Vibe-Company/armada/issues/4922)) ([b8cbc8d](https://github.com/The-Vibe-Company/armada/commit/b8cbc8d75b295b75dea87253a8f39f12c69eb77f))

## [14.29.0](https://github.com/The-Vibe-Company/armada/compare/v14.28.1...v14.29.0) (2026-12-27)


### Features

* **db:** pin durable agents to one Docker installation ([#4844](https://github.com/The-Vibe-Company/armada/issues/4844)) ([c417172](https://github.com/The-Vibe-Company/armada/commit/c4171721865e66b2e645c93f1afd279d369288f6))
* **docker-host:** reconcile durable actor volumes across restarts ([#4853](https://github.com/The-Vibe-Company/armada/issues/4853)) ([c1fccd0](https://github.com/The-Vibe-Company/armada/commit/c1fccd03d999925a844727b83e2c64d0e36b04a5))
* **docker:** admit private durable actor launches ([#4848](https://github.com/The-Vibe-Company/armada/issues/4848)) ([782e338](https://github.com/The-Vibe-Company/armada/commit/782e33886e83f2131471a16dae2b724cabe483d0))
* **docker:** bind durable volumes to authorized host mailbox work ([#4854](https://github.com/The-Vibe-Company/armada/issues/4854)) ([1709477](https://github.com/The-Vibe-Company/armada/commit/1709477a8e5a0f2c25414de868115459d5e0bc32))
* **docker:** isolate durable actor volumes across wakes ([#4845](https://github.com/The-Vibe-Company/armada/issues/4845)) ([3000062](https://github.com/The-Vibe-Company/armada/commit/300006288f423162cbca429c12768d45ebb29442))
* **docker:** launch durable actors through the machine mailbox ([#4864](https://github.com/The-Vibe-Company/armada/issues/4864)) ([24deebb](https://github.com/The-Vibe-Company/armada/commit/24deebb9dec156236984126cf2b58c3a21429e00))
* **docker:** reconcile archived actor volumes through the host mailbox ([#4870](https://github.com/The-Vibe-Company/armada/issues/4870)) ([33b1ea3](https://github.com/The-Vibe-Company/armada/commit/33b1ea348c5a20f9c636e48b7e02d4e22efb37bd))
* **durable:** admit host launches under the current wake claim ([#4874](https://github.com/The-Vibe-Company/armada/issues/4874)) ([7984dfd](https://github.com/The-Vibe-Company/armada/commit/7984dfdff19d9a7e3e09fcc6d6d3eea215995d66))
* **durable:** enable Docker templates across the public contract ([#4899](https://github.com/The-Vibe-Company/armada/issues/4899)) ([67cf519](https://github.com/The-Vibe-Company/armada/commit/67cf519de166a096bf4547a7a5d1a3378946e733))
* **durable:** pin authorized Docker template revisions to one installation ([#4847](https://github.com/The-Vibe-Company/armada/issues/4847)) ([fcbeb59](https://github.com/The-Vibe-Company/armada/commit/fcbeb59be433f36ff45a634ab790f7d7e17134d1))


### Bug Fixes

* **docker-host:** finish preparing pristine actor mounts on replay ([#4888](https://github.com/The-Vibe-Company/armada/issues/4888)) ([2581d61](https://github.com/The-Vibe-Company/armada/commit/2581d6102963d03a0d3d2044a5a5615358808202))
* **docker-host:** preserve durable receipts across legacy compaction ([#4908](https://github.com/The-Vibe-Company/armada/issues/4908)) ([5092919](https://github.com/The-Vibe-Company/armada/commit/50929199b393f241427227d8a2a23e7c62d25175))
* **docker-host:** preserve first mount preparation after a failed read ([#4893](https://github.com/The-Vibe-Company/armada/issues/4893)) ([1b24f59](https://github.com/The-Vibe-Company/armada/commit/1b24f596332e7dca73b5d5af462ad46d2e074884))
* **docker-host:** preserve first mount preparation through failed recovery ([#4907](https://github.com/The-Vibe-Company/armada/issues/4907)) ([b2ff758](https://github.com/The-Vibe-Company/armada/commit/b2ff758f4bee863e0f0d0ab4c21d59bc1029323e))
* **docker-host:** preserve managed installs with durable actor state ([#4868](https://github.com/The-Vibe-Company/armada/issues/4868)) ([82556c4](https://github.com/The-Vibe-Company/armada/commit/82556c498a7be3313b6dde568ff12ef59c10b234))
* **docker-host:** preserve volume ownership across initial delivery and cleanup ([#4911](https://github.com/The-Vibe-Company/armada/issues/4911)) ([5bea3b6](https://github.com/The-Vibe-Company/armada/commit/5bea3b636a9ef8af4c7917c422b89a822924e85e))
* **docker-host:** recover confirmed failures before ownership transfer ([#4914](https://github.com/The-Vibe-Company/armada/issues/4914)) ([aee8c29](https://github.com/The-Vibe-Company/armada/commit/aee8c2983185926c5cf64f89fc4970db5f47556b))
* **docker-host:** require physical cleanup before actor archive ([#4859](https://github.com/The-Vibe-Company/armada/issues/4859)) ([66f43db](https://github.com/The-Vibe-Company/armada/commit/66f43dbec7f2e47d5294f343367ddae264cd6e55))
* **docker-host:** restore managed installations after interrupted uninstall ([#4875](https://github.com/The-Vibe-Company/armada/issues/4875)) ([3a7cddc](https://github.com/The-Vibe-Company/armada/commit/3a7cddc0325651e616d122044e0d967517302191))
* **docker-host:** verify startup files during uninstall rollback ([#4883](https://github.com/The-Vibe-Company/armada/issues/4883)) ([899b4af](https://github.com/The-Vibe-Company/armada/commit/899b4af03feb199ff19a48594c7a123d1e108156))
* **docker:** count pending launches in host capacity ([#4856](https://github.com/The-Vibe-Company/armada/issues/4856)) ([2d4c679](https://github.com/The-Vibe-Company/armada/commit/2d4c6796cd2921cd6990f3becbf81ce051c210c3))
* **docker:** fence manual actor stops before create acknowledgement ([#4882](https://github.com/The-Vibe-Company/armada/issues/4882)) ([e8dab85](https://github.com/The-Vibe-Company/armada/commit/e8dab85a0ecc918d87b6b2b8253d416b47b99bcb))
* **docker:** honor confirmed exceptional backing removals ([#4895](https://github.com/The-Vibe-Company/armada/issues/4895)) ([d7dad16](https://github.com/The-Vibe-Company/armada/commit/d7dad16c479071a02001bb6d4437efb44d56e744))
* **docker:** keep managed hosts registered until durable cleanup settles ([#4878](https://github.com/The-Vibe-Company/armada/issues/4878)) ([7aa285c](https://github.com/The-Vibe-Company/armada/commit/7aa285ce4917064c77e3e51084ffef7ae363ca54))
* **docker:** let unrelated work pass deferred volume archives ([#4876](https://github.com/The-Vibe-Company/armada/issues/4876)) ([41c3d83](https://github.com/The-Vibe-Company/armada/commit/41c3d83fb96aad361ce2dc8174ea050c97ca1d34))
* **docker:** preserve cleanup evidence for attached actors ([#4877](https://github.com/The-Vibe-Company/armada/issues/4877)) ([00b5141](https://github.com/The-Vibe-Company/armada/commit/00b51411b9cf013dfb78a832e9522b69ba5ef10e))
* **docker:** preserve cleanup receipts across durable actor sleeps ([#4858](https://github.com/The-Vibe-Company/armada/issues/4858)) ([1cd1baf](https://github.com/The-Vibe-Company/armada/commit/1cd1bafdd1d421ee346c0ec8d2118af042e23b74))
* **docker:** preserve enrolled launches through expiry and SQL outages ([#4884](https://github.com/The-Vibe-Company/armada/issues/4884)) ([32a4735](https://github.com/The-Vibe-Company/armada/commit/32a473533c16cf99c7d1f87be2985dd19466d5b9))
* **docker:** preserve known job results and usage in sandbox status ([#4904](https://github.com/The-Vibe-Company/armada/issues/4904)) ([8e7a60f](https://github.com/The-Vibe-Company/armada/commit/8e7a60f8d8bdbd287dcc86b01ca3a484e821553b))
* **docker:** preserve snapshot cleanup receipts through maintenance ([#4869](https://github.com/The-Vibe-Company/armada/issues/4869)) ([85ce23b](https://github.com/The-Vibe-Company/armada/commit/85ce23bd7f2fbcdfdac5841489c96b5492ad40c5))
* **docker:** preserve snapshot identity and deadlines during allocation ([#4849](https://github.com/The-Vibe-Company/armada/issues/4849)) ([904a842](https://github.com/The-Vibe-Company/armada/commit/904a84200c7cf2e4b603accb8a05769baeb8b9a3))
* **docker:** preserve the admitted official image across releases ([#4906](https://github.com/The-Vibe-Company/armada/issues/4906)) ([60e63d1](https://github.com/The-Vibe-Company/armada/commit/60e63d151986d3dc0e0ad5e946a1d4dbb51bca70))
* **docker:** recheck exec expiry and durable state before handoff ([#4862](https://github.com/The-Vibe-Company/armada/issues/4862)) ([6c67faa](https://github.com/The-Vibe-Company/armada/commit/6c67faa6184330c8d68161f693af3b993491b190))
* **docker:** reconcile ambiguous first launch commits ([#4892](https://github.com/The-Vibe-Company/armada/issues/4892)) ([bd097b6](https://github.com/The-Vibe-Company/armada/commit/bd097b64a085e40395d032cd4ea29641f2ee1c3b))
* **docker:** reconcile cancelled durable stops and manual removal ([#4871](https://github.com/The-Vibe-Company/armada/issues/4871)) ([325c2c0](https://github.com/The-Vibe-Company/armada/commit/325c2c0f5d42a9a42c866a97401e0e0501c7ed1a))
* **docker:** reconcile confirmed deletion of attached actor backings ([#4890](https://github.com/The-Vibe-Company/armada/issues/4890)) ([69ca549](https://github.com/The-Vibe-Company/armada/commit/69ca549345329b3fa045e314c0b5a806161cd2c9))
* **docker:** reconcile durable backing machine stops ([#4857](https://github.com/The-Vibe-Company/armada/issues/4857)) ([d507635](https://github.com/The-Vibe-Company/armada/commit/d507635789061773afaeaae152475167e634378e))
* **docker:** reconcile enrolled actors after launch expiry ([#4872](https://github.com/The-Vibe-Company/armada/issues/4872)) ([6c7f81a](https://github.com/The-Vibe-Company/armada/commit/6c7f81acdae1ba479bf2b95d1486399f7ca760b7))
* **docker:** reconcile incomplete durable creates before release ([#4863](https://github.com/The-Vibe-Company/armada/issues/4863)) ([7ad995f](https://github.com/The-Vibe-Company/armada/commit/7ad995fc47717399a2ae7378873a898b46f18d32))
* **docker:** reconcile partial creates after authenticated cleanup ([#4880](https://github.com/The-Vibe-Company/armada/issues/4880)) ([cafa6b3](https://github.com/The-Vibe-Company/armada/commit/cafa6b3aa17093d88220fb71cf0cbb0570126f02))
* **docker:** reconcile partial deletes after late machine identity ([#4887](https://github.com/The-Vibe-Company/armada/issues/4887)) ([a3d1bc2](https://github.com/The-Vibe-Company/armada/commit/a3d1bc28f709867fd65e549eaf30b321b8f6acd0))
* **docker:** seal cancelled durable launches and recheck held polls ([#4860](https://github.com/The-Vibe-Company/armada/issues/4860)) ([f54cd45](https://github.com/The-Vibe-Company/armada/commit/f54cd45b953d942a813c60a8c02d620d31b63ee7))
* **docker:** settle expired manual stops before actor detach ([#4886](https://github.com/The-Vibe-Company/armada/issues/4886)) ([a9b4a6f](https://github.com/The-Vibe-Company/armada/commit/a9b4a6f672b4da6794247caef9c5f0499dff23f4))
* **durable:** honor Docker idle deadlines after clock corrections ([#4898](https://github.com/The-Vibe-Company/armada/issues/4898)) ([4c58421](https://github.com/The-Vibe-Company/armada/commit/4c584212de38df3a0ff589452eb1e135feb6d5a4))
* **durable:** isolate host wake admission attempts across ordered events ([#4889](https://github.com/The-Vibe-Company/armada/issues/4889)) ([ece8c0d](https://github.com/The-Vibe-Company/armada/commit/ece8c0de3437133016bacf132df9890e68adfdc8))
* **durable:** keep a bounded cause for failed event deliveries ([#4901](https://github.com/The-Vibe-Company/armada/issues/4901)) ([31c7078](https://github.com/The-Vibe-Company/armada/commit/31c707834483a2b7b93e46a402f0454014c743e3))
* **durable:** reconcile attached host wakes and archives ([#4881](https://github.com/The-Vibe-Company/armada/issues/4881)) ([7f4a324](https://github.com/The-Vibe-Company/armada/commit/7f4a324d6f6651034bcbf5daf34c3cee93695ac1))
* **durable:** serialize host events under the actor lock ([#4896](https://github.com/The-Vibe-Company/armada/issues/4896)) ([6e79fb0](https://github.com/The-Vibe-Company/armada/commit/6e79fb010d0a4f64f89a61a2243c7fea8b7121f4))
* **server:** bound authorized status observations and response enrichment ([#4910](https://github.com/The-Vibe-Company/armada/issues/4910)) ([8e6e657](https://github.com/The-Vibe-Company/armada/commit/8e6e657a41f64aee36096f2d7c28d2a816819f76))
* **server:** clear expired initial-turn payloads only after work settles ([#4900](https://github.com/The-Vibe-Company/armada/issues/4900)) ([faf43cc](https://github.com/The-Vibe-Company/armada/commit/faf43cc62e61ac865c754250fcc37cbf7cdb23d9))
* **server:** discard rejected status before reloading a lifecycle winner ([#4915](https://github.com/The-Vibe-Company/armada/issues/4915)) ([7eec45f](https://github.com/The-Vibe-Company/armada/commit/7eec45fcccd91f633631d64cccb672fa3a449238))
* **server:** enforce the original deadline for sandbox status and waits ([#4905](https://github.com/The-Vibe-Company/armada/issues/4905)) ([239f5c1](https://github.com/The-Vibe-Company/armada/commit/239f5c10d8ba1d8962eda8de15c2e32738494c49))
* **server:** keep current turn evidence when the status deadline expires ([#4912](https://github.com/The-Vibe-Company/armada/issues/4912)) ([9fd5a54](https://github.com/The-Vibe-Company/armada/commit/9fd5a5490b43a4afab472300c7008fc7c12f252b))
* **server:** reconcile uncertain turn receipts and narrow status reads ([#4902](https://github.com/The-Vibe-Company/armada/issues/4902)) ([2cc68ee](https://github.com/The-Vibe-Company/armada/commit/2cc68ee014d1e19f37f21adf6c0500fe3ad23009))

## [14.28.1](https://github.com/The-Vibe-Company/armada/compare/v14.28.0...v14.28.1) (2026-12-25)


### Bug Fixes

* **runtime:** isolate repository refresh from model Git variables and keep credential state on setup resume ([#4838](https://github.com/The-Vibe-Company/armada/issues/4838)) ([56df47a](https://github.com/The-Vibe-Company/armada/commit/56df47a8e54d92bfd0096ea180bb653946a72ae4))

## [14.28.0](https://github.com/The-Vibe-Company/armada/compare/v14.27.4...v14.28.0) (2026-12-24)


### Features

* **durable-agents:** read and stop an actor's own child ([#4836](https://github.com/The-Vibe-Company/armada/issues/4836)) ([94fea7c](https://github.com/The-Vibe-Company/armada/commit/94fea7c5bd39aa2809fe3f28b934ed430117d319))

## [14.27.4](https://github.com/The-Vibe-Company/armada/compare/v14.27.3...v14.27.4) (2026-12-24)


### Bug Fixes

* **server:** terminate a snapshot sandbox whose repository refresh is refused ([#4834](https://github.com/The-Vibe-Company/armada/issues/4834)) ([2a2ee05](https://github.com/The-Vibe-Company/armada/commit/2a2ee054347c26c9fbf839dbb3c39e844faaa800))

## [14.27.3](https://github.com/The-Vibe-Company/armada/compare/v14.27.2...v14.27.3) (2026-12-24)


### Bug Fixes

* **server:** cache private GitHub repository visibility for 10 minutes ([#4832](https://github.com/The-Vibe-Company/armada/issues/4832)) ([1426190](https://github.com/The-Vibe-Company/armada/commit/142619074f3a819a89e1967d574d1f989cabf45b))

## [14.27.2](https://github.com/The-Vibe-Company/armada/compare/v14.27.1...v14.27.2) (2026-12-24)


### Bug Fixes

* **docker:** keep a launch whose runtime enrols before its host reports ([#4824](https://github.com/The-Vibe-Company/armada/issues/4824)) ([04b6717](https://github.com/The-Vibe-Company/armada/commit/04b6717fd260d0ed60cce2c17bef0b52d92f1200))
* **runtime:** collect orphaned processes in the sandbox ([#4827](https://github.com/The-Vibe-Company/armada/issues/4827)) ([e6e723f](https://github.com/The-Vibe-Company/armada/commit/e6e723f3ef5559ddcf998aedcf7df9cbd68e4a1a))
* **smoke:** let staging pass while the Docker host is off ([#4831](https://github.com/The-Vibe-Company/armada/issues/4831)) ([7740f70](https://github.com/The-Vibe-Company/armada/commit/7740f70bf7e3e703fc96d929fd0be7abd8fe606d))
* **smoke:** stop the automatic smoke launching on Docker hosts ([#4829](https://github.com/The-Vibe-Company/armada/issues/4829)) ([a9feccf](https://github.com/The-Vibe-Company/armada/commit/a9feccf28d32afe395f745fba23550aeb7c1fb37))

## [14.27.1](https://github.com/The-Vibe-Company/armada/compare/v14.27.0...v14.27.1) (2026-12-23)


### Bug Fixes

* **core:** check a protected snapshot retirement hourly ([#4820](https://github.com/The-Vibe-Company/armada/issues/4820)) ([e62d56f](https://github.com/The-Vibe-Company/armada/commit/e62d56f33bf7b2d636e1af64516fb39472d5f12b))
* **server:** bound the sandbox status read ([#4819](https://github.com/The-Vibe-Company/armada/issues/4819)) ([21049de](https://github.com/The-Vibe-Company/armada/commit/21049de97cc524aac0acf6a48951e0e27898a3ac))
* **server:** keep retrying a first prompt through a short contention ([#4821](https://github.com/The-Vibe-Company/armada/issues/4821)) ([8845e8c](https://github.com/The-Vibe-Company/armada/commit/8845e8ca0ac9d9524f1958e5e3e988bbcc20ca4e))

## [14.27.0](https://github.com/The-Vibe-Company/armada/compare/v14.26.0...v14.27.0) (2026-12-23)


### Features

* **durable:** let the owner move a durable agent to a revision with a changed definition ([#4816](https://github.com/The-Vibe-Company/armada/issues/4816)) ([62279fd](https://github.com/The-Vibe-Company/armada/commit/62279fd5f4d075957ec9bec98186a7c867358489))


### Bug Fixes

* **agent-runtime:** recognize an API key that reached its spend limit ([#4813](https://github.com/The-Vibe-Company/armada/issues/4813)) ([e158a0b](https://github.com/The-Vibe-Company/armada/commit/e158a0bd470d069ee5195b9ea7061bc218e4a4ea))
* **docker:** measure CPUs in use instead of trusting the load average ([#4810](https://github.com/The-Vibe-Company/armada/issues/4810)) ([098332d](https://github.com/The-Vibe-Company/armada/commit/098332d695fc2e4964f983b1e3d9205fb732525c))
* **durable-agents:** serve agents in parallel and replace a machine that never turns healthy ([#4815](https://github.com/The-Vibe-Company/armada/issues/4815)) ([48a9003](https://github.com/The-Vibe-Company/armada/commit/48a9003b761ecbe4ccfc46b20598e3a023610243))

## [14.26.0](https://github.com/The-Vibe-Company/armada/compare/v14.25.5...v14.26.0) (2026-12-23)


### Features

* **mcp-server:** let a durable actor launch children that stop when idle ([#4805](https://github.com/The-Vibe-Company/armada/issues/4805)) ([404eaa8](https://github.com/The-Vibe-Company/armada/commit/404eaa84bf8db838a945c5537c19b90067445bac))


### Bug Fixes

* **mcp-server:** check runtime polls and sessions in one statement inside a bounded lane ([#4804](https://github.com/The-Vibe-Company/armada/issues/4804)) ([604fa96](https://github.com/The-Vibe-Company/armada/commit/604fa9659cc67081c6bd50cdcef668978d188430))
* **mcp-server:** keep a confirmed exit when a failed sandbox is stopped again ([#4808](https://github.com/The-Vibe-Company/armada/issues/4808)) ([7108806](https://github.com/The-Vibe-Company/armada/commit/7108806c661c2492c065a3c5f8fd9d6948b7d611))
* **mcp-server:** report a definite child launch refusal instead of unavailable ([#4796](https://github.com/The-Vibe-Company/armada/issues/4796)) ([57c319f](https://github.com/The-Vibe-Company/armada/commit/57c319ffe930b6f12572d29e025f5bff81a3b32a))
* **runtime:** return to the WebSocket after a loss with a jittered, growing redial ([#4806](https://github.com/The-Vibe-Company/armada/issues/4806)) ([905aa39](https://github.com/The-Vibe-Company/armada/commit/905aa392a8d0bc39361e3c2bb2a45d25d2d26b23))

## [14.25.5](https://github.com/The-Vibe-Company/armada/compare/v14.25.4...v14.25.5) (2026-12-23)


### Bug Fixes

* **core:** reuse recent GitHub identity checks and survive a spent API quota ([#4795](https://github.com/The-Vibe-Company/armada/issues/4795)) ([cefbf3e](https://github.com/The-Vibe-Company/armada/commit/cefbf3ece40094681b73a7af18e079a86914ede8))

## [14.25.4](https://github.com/The-Vibe-Company/armada/compare/v14.25.3...v14.25.4) (2026-12-22)


### Bug Fixes

* **railway:** preserve GitHub sources during server settings cutover ([#4789](https://github.com/The-Vibe-Company/armada/issues/4789)) ([3a70d48](https://github.com/The-Vibe-Company/armada/commit/3a70d486b5c2158233905e9e77e82c24e2457215))

## [14.25.3](https://github.com/The-Vibe-Company/armada/compare/v14.25.2...v14.25.3) (2026-12-22)


### Bug Fixes

* **server:** finish idle runtime and host polls during shutdown ([#4787](https://github.com/The-Vibe-Company/armada/issues/4787)) ([d625520](https://github.com/The-Vibe-Company/armada/commit/d625520eadfaf0d4d7b129c98ed058cc71fe6851))

## [14.25.2](https://github.com/The-Vibe-Company/armada/compare/v14.25.1...v14.25.2) (2026-12-22)


### Bug Fixes

* **server:** retain Modal disks after failed Git capture ([#4785](https://github.com/The-Vibe-Company/armada/issues/4785)) ([d7836c5](https://github.com/The-Vibe-Company/armada/commit/d7836c57552170acfd534a196d2621d81ca35af8))

## [14.25.1](https://github.com/The-Vibe-Company/armada/compare/v14.25.0...v14.25.1) (2026-12-21)


### Bug Fixes

* **accounts:** enforce managed model limits on OpenCode turns ([#4783](https://github.com/The-Vibe-Company/armada/issues/4783)) ([21975ca](https://github.com/The-Vibe-Company/armada/commit/21975ca8ae40d62283158787a5a528f5ed2d4998))
* **api:** classify missing log targets and state refusals correctly ([#4781](https://github.com/The-Vibe-Company/armada/issues/4781)) ([77e9d3f](https://github.com/The-Vibe-Company/armada/commit/77e9d3f185f57aa204da8b24206147b1e9fe6c6e))
* **cli:** diagnose account capacity reads without leaking responses ([#4780](https://github.com/The-Vibe-Company/armada/issues/4780)) ([399a4b0](https://github.com/The-Vibe-Company/armada/commit/399a4b000ae63b14a337369df6643569ea2783f8))
* **cli:** distinguish interrupted snapshot polling from build failure ([#4775](https://github.com/The-Vibe-Company/armada/issues/4775)) ([eace133](https://github.com/The-Vibe-Company/armada/commit/eace133f69cb2fcf78b19f0d6228a7c668c15e4a))
* **exec:** preserve runtime command identity across lost responses ([#4782](https://github.com/The-Vibe-Company/armada/issues/4782)) ([c9f6961](https://github.com/The-Vibe-Company/armada/commit/c9f6961e6d055040fda974bbd55f3d4509eacff6))
* **jobs:** identify failed worker attempts in operator logs ([#4779](https://github.com/The-Vibe-Company/armada/issues/4779)) ([43ba8aa](https://github.com/The-Vibe-Company/armada/commit/43ba8aa23f8cd1d52dd3f098d5821fd2a64d8915))
* **opencode:** report reasoning-only turns without replaying them ([#4778](https://github.com/The-Vibe-Company/armada/issues/4778)) ([f390938](https://github.com/The-Vibe-Company/armada/commit/f39093867690e734d5f1cc33728e05c46295ddf1))
* **runtime:** preserve command diagnostic names in release builds ([#4774](https://github.com/The-Vibe-Company/armada/issues/4774)) ([2e2b174](https://github.com/The-Vibe-Company/armada/commit/2e2b1745be05db7530e192f6bb15454378b44fb5))
* **runtime:** refuse live controls before runtime readiness ([#4771](https://github.com/The-Vibe-Company/armada/issues/4771)) ([c6fbba5](https://github.com/The-Vibe-Company/armada/commit/c6fbba5698659e3cc21fe5e2ff9736e81d46068a))
* **runtime:** stop reconnecting to policy-disabled relays ([#4772](https://github.com/The-Vibe-Company/armada/issues/4772)) ([6539e84](https://github.com/The-Vibe-Company/armada/commit/6539e84bcdde4afddf271b398cb216f86af4e360))
* **sandbox:** resolve short IDs with a scoped UUID range ([#4776](https://github.com/The-Vibe-Company/armada/issues/4776)) ([8808e40](https://github.com/The-Vibe-Company/armada/commit/8808e40807a65191a041b0050953781578ed3f7d))
* **sandbox:** withhold wake guidance for unrecoverable stops ([#4777](https://github.com/The-Vibe-Company/armada/issues/4777)) ([b18e6e7](https://github.com/The-Vibe-Company/armada/commit/b18e6e7de3356e639ecc3c0ddee062514c85ff21))

## [14.25.0](https://github.com/The-Vibe-Company/armada/compare/v14.24.0...v14.25.0) (2026-12-21)


### Features

* **claude:** default to Opus 5.6 and offer Sonnet 5.6 ([#4768](https://github.com/The-Vibe-Company/armada/issues/4768)) ([7253ba4](https://github.com/The-Vibe-Company/armada/commit/7253ba4d88bc4773f262796b44c7649ad2445dbc))

## [14.24.0](https://github.com/The-Vibe-Company/armada/compare/v14.23.2...v14.24.0) (2026-12-21)


### Features

* **durable:** add SDK, CLI and docs for durable agent image update ([#4764](https://github.com/The-Vibe-Company/armada/issues/4764)) ([acd9360](https://github.com/The-Vibe-Company/armada/commit/acd936013d099700f1e5927500956fdbed7d8df1))
* **mcp-server:** change the image of a sleeping or failed durable agent ([#4765](https://github.com/The-Vibe-Company/armada/issues/4765)) ([d40968c](https://github.com/The-Vibe-Company/armada/commit/d40968c62865c6d8295ab40ad930140a7aa2b135))


### Bug Fixes

* **mcp-server:** stop a failed durable runtime before detaching the agent ([#4767](https://github.com/The-Vibe-Company/armada/issues/4767)) ([61cb65f](https://github.com/The-Vibe-Company/armada/commit/61cb65f5208002c1b9fefbe7aede3319f82cf78a))

## [14.23.2](https://github.com/The-Vibe-Company/armada/compare/v14.23.1...v14.23.2) (2026-12-15)


### Bug Fixes

* **release:** verify the deployed commit on production health events ([#4735](https://github.com/The-Vibe-Company/armada/issues/4735)) ([a4075db](https://github.com/The-Vibe-Company/armada/commit/a4075dbe5af479c20de350073baca5da170abc74))

## [14.23.1](https://github.com/The-Vibe-Company/armada/compare/v14.23.0...v14.23.1) (2026-12-15)


### Bug Fixes

* **release:** check the staging and fixture evidence before production approval ([#4729](https://github.com/The-Vibe-Company/armada/issues/4729)) ([977e848](https://github.com/The-Vibe-Company/armada/commit/977e8488a29c99308012e03c8ce01573fc69e330))
* **release:** report registry delays and isolate publication failures ([#4731](https://github.com/The-Vibe-Company/armada/issues/4731)) ([8da8990](https://github.com/The-Vibe-Company/armada/commit/8da89900a83b55420c108691706351a08272ef4b))
* **release:** stop dispatching duplicate CI for version pull requests ([#4724](https://github.com/The-Vibe-Company/armada/issues/4724)) ([c3a4727](https://github.com/The-Vibe-Company/armada/commit/c3a4727c366671feaae89b5c89e48a11b0a2f57c))


### Performance Improvements

* **release:** build the sandbox baseline alongside runtime artifacts ([#4725](https://github.com/The-Vibe-Company/armada/issues/4725)) ([648b507](https://github.com/The-Vibe-Company/armada/commit/648b507cecbb6b1a1af2d37c76c6b8657de8a5aa))
* **release:** install deployment clients while building the configuration validator ([#4728](https://github.com/The-Vibe-Company/armada/issues/4728)) ([cfb2272](https://github.com/The-Vibe-Company/armada/commit/cfb22724faebf11edf4de9b2d99d22f00ba03a7d))
* **release:** keep pinned agent archives in a reusable sandbox image layer ([#4732](https://github.com/The-Vibe-Company/armada/issues/4732)) ([f3d9be4](https://github.com/The-Vibe-Company/armada/commit/f3d9be47fa00b093a2e925abb89bc31bc957adfa))
* **release:** overlap shared account probes with idle expiry observation ([#4727](https://github.com/The-Vibe-Company/armada/issues/4727)) ([27cbe18](https://github.com/The-Vibe-Company/armada/commit/27cbe180d4b924c01fdc82f6d9eaae1799be86f3))
* **release:** overlap the staging dashboard build with Railway health checks ([#4726](https://github.com/The-Vibe-Company/armada/issues/4726)) ([8f1208e](https://github.com/The-Vibe-Company/armada/commit/8f1208e58c7d6e2d4e449f588ff2e25d8c52bbd3))
* **release:** reuse the verified sandbox baseline within a UTC day ([#4733](https://github.com/The-Vibe-Company/armada/issues/4733)) ([2da5217](https://github.com/The-Vibe-Company/armada/commit/2da5217c999b39d67cadc4b8dd897ea6e79c341e))
* **release:** verify published packages against the original binary run in parallel ([#4734](https://github.com/The-Vibe-Company/armada/issues/4734)) ([b63b634](https://github.com/The-Vibe-Company/armada/commit/b63b6345cc406100f5f98390ef95702ffdfc13b7))

## [14.23.0](https://github.com/The-Vibe-Company/armada/compare/v14.22.1...v14.23.0) (2026-12-15)


### Features

* **core:** select template accounts by quota and shared API budgets ([#4705](https://github.com/The-Vibe-Company/armada/issues/4705)) ([4451f70](https://github.com/The-Vibe-Company/armada/commit/4451f70ad62266b71868289e21e934b6fb7d69e9))
* **dashboard:** edit ordered accounts and thresholds on templates ([#4716](https://github.com/The-Vibe-Company/armada/issues/4716)) ([b8134e1](https://github.com/The-Vibe-Company/armada/commit/b8134e17483bcf98e812fde6a1e8dbe56d342f85))
* **dashboard:** manage per-account and per-template API spending limits ([#4717](https://github.com/The-Vibe-Company/armada/issues/4717)) ([d05544a](https://github.com/The-Vibe-Company/armada/commit/d05544a2cc26ad2b80312d9fe8227f79ff7caecc))
* **db:** record API budget limits and exact turn completion periods ([#4706](https://github.com/The-Vibe-Company/armada/issues/4706)) ([a6c5693](https://github.com/The-Vibe-Company/armada/commit/a6c5693bd11840befd84e1381dc8718ab44aa0ab))
* **server:** bind retained template turns atomically at resume ([#4713](https://github.com/The-Vibe-Company/armada/issues/4713)) ([eafc318](https://github.com/The-Vibe-Company/armada/commit/eafc318f1cbeaaff7bc6c7bf55d3c2e0d0cb5b63))
* **server:** check API budgets before dispatching new messages ([#4710](https://github.com/The-Vibe-Company/armada/issues/4710)) ([41d8f02](https://github.com/The-Vibe-Company/armada/commit/41d8f02ea6e77e73fa63c597ec4f33b04b695a93))
* **server:** enforce both API budgets before reserving launch capacity ([#4709](https://github.com/The-Vibe-Company/armada/issues/4709)) ([cf4ae92](https://github.com/The-Vibe-Company/armada/commit/cf4ae924b95dd30070a54e1a959e55d895010c86))
* **server:** manage account and template API budgets through personal sessions ([#4708](https://github.com/The-Vibe-Company/armada/issues/4708)) ([1c57d85](https://github.com/The-Vibe-Company/armada/commit/1c57d85f712cdbe2db7c4e242eeb6c8ecad2933b))
* **server:** preserve queued template prompts across retained pauses ([#4714](https://github.com/The-Vibe-Company/armada/issues/4714)) ([c9d9edd](https://github.com/The-Vibe-Company/armada/commit/c9d9edd5b3b339d4e69ce95646c32676e025a2dd))
* **server:** re-evaluate ordered templates before queued messages ([#4715](https://github.com/The-Vibe-Company/armada/issues/4715)) ([133d604](https://github.com/The-Vibe-Company/armada/commit/133d604fe3b762d6e695c9aacd9c3570be76a539))
* **templates:** select ordered accounts and models for each launch ([#4711](https://github.com/The-Vibe-Company/armada/issues/4711)) ([afbec90](https://github.com/The-Vibe-Company/armada/commit/afbec90a4d296c3c002ee9f637aab5a612e4346e))


### Bug Fixes

* **dashboard:** expose Gemini spending limits and agent resume constraints ([#4720](https://github.com/The-Vibe-Company/armada/issues/4720)) ([69169e8](https://github.com/The-Vibe-Company/armada/commit/69169e881d6c6e65f594cfa5e201071d110cf2cd))
* **server:** meter Gemini API keys separately from Google subscriptions ([#4719](https://github.com/The-Vibe-Company/armada/issues/4719)) ([65ec7ee](https://github.com/The-Vibe-Company/armada/commit/65ec7ee65320e6a0ee3f32f7a69c09278f6849e1))

## [14.22.1](https://github.com/The-Vibe-Company/armada/compare/v14.22.0...v14.22.1) (2026-12-15)


### Bug Fixes

* **mcp-server:** scope durable drain jobs to the actor and generation ([#4699](https://github.com/The-Vibe-Company/armada/issues/4699)) ([49bf840](https://github.com/The-Vibe-Company/armada/commit/49bf840ed9073a95a4aacc3188cfc85d66b2ecc8))
* **server:** report terminal quota refusals to durable parents ([#4702](https://github.com/The-Vibe-Company/armada/issues/4702)) ([a82ae9d](https://github.com/The-Vibe-Company/armada/commit/a82ae9d8ae93a8013ad659682b53c88ea95b7c17))

## [14.22.0](https://github.com/The-Vibe-Company/armada/compare/v14.21.2...v14.22.0) (2026-12-14)


### Features

* **agent-runtime:** collect Git work without interrupting an enrolled sandbox ([#4683](https://github.com/The-Vibe-Company/armada/issues/4683)) ([4c7ac10](https://github.com/The-Vibe-Company/armada/commit/4c7ac102c8921dac21d709363f93604273f4baba))
* **agent-runtime:** ship Codex 0.177.4 for GPT-6.3 Astra ([#4693](https://github.com/The-Vibe-Company/armada/issues/4693)) ([f7becc3](https://github.com/The-Vibe-Company/armada/commit/f7becc35dd46b44559becae30852dbb3affcde4a))
* **cli:** save work after a turn and verify private archive downloads ([#4691](https://github.com/The-Vibe-Company/armada/issues/4691)) ([e154bce](https://github.com/The-Vibe-Company/armada/commit/e154bcee17563af5e3701abf66cbf9fb239a63f4))
* **core:** offer GPT-6.3 Astra for Codex sandboxes and templates ([#4694](https://github.com/The-Vibe-Company/armada/issues/4694)) ([3066f79](https://github.com/The-Vibe-Company/armada/commit/3066f79044df7f8b49f65ab8a4de7cd25ad5e0f7))
* **core:** validate incremental Git archives before durable publication ([#4685](https://github.com/The-Vibe-Company/armada/issues/4685)) ([72eb73d](https://github.com/The-Vibe-Company/armada/commit/72eb73db48d96204fbf98ef43ff34beca71eedd9))
* **sdk:** expose confirmed Git saves and private archive reads ([#4690](https://github.com/The-Vibe-Company/armada/issues/4690)) ([6449d36](https://github.com/The-Vibe-Company/armada/commit/6449d36f0eaaf530e309beb870beb7260e1f54b6))
* **server:** expand compressed work after authorized recovery reads ([#4688](https://github.com/The-Vibe-Company/armada/issues/4688)) ([bd50148](https://github.com/The-Vibe-Company/armada/commit/bd50148bf5177c4a8e81c4339c3e444208d767fc))
* **server:** save Docker Git work off host with a confirmed receipt ([#4689](https://github.com/The-Vibe-Company/armada/issues/4689)) ([009c815](https://github.com/The-Vibe-Company/armada/commit/009c815b65a698d644c498869fdbff904ba442fc))


### Bug Fixes

* **agent-runtime:** run Git reads in the compiled Docker runtime ([#4687](https://github.com/The-Vibe-Company/armada/issues/4687)) ([2a86252](https://github.com/The-Vibe-Company/armada/commit/2a8625231eaddfd813dc78bb9256e6ac99b25bba))
* **core:** preserve unpublished commits on inactive branches and tags ([#4680](https://github.com/The-Vibe-Company/armada/issues/4680)) ([5a2c1f0](https://github.com/The-Vibe-Company/armada/commit/5a2c1f01022c1be66746fa7a0a63db6e7214a90b))
* **server:** read private Docker recovery offline and purge archives on deletion ([#4681](https://github.com/The-Vibe-Company/armada/issues/4681)) ([3fab239](https://github.com/The-Vibe-Company/armada/commit/3fab23914273a0ac869464b727c7832fbd314c00))


### Performance Improvements

* **agent-runtime:** bound journal reads on restart and idle checks ([#4671](https://github.com/The-Vibe-Company/armada/issues/4671)) ([e757ac6](https://github.com/The-Vibe-Company/armada/commit/e757ac6124ba29cf856046cc923d3cda3a422510))
* **agent-runtime:** skip process scans for confirmed absent groups ([#4674](https://github.com/The-Vibe-Company/armada/issues/4674)) ([d10221e](https://github.com/The-Vibe-Company/armada/commit/d10221e7584dd3d3b9e38aa89359d6845ebe9fde))
* **server:** schedule output capture in batches after launch bursts ([#4679](https://github.com/The-Vibe-Company/armada/issues/4679)) ([a052b18](https://github.com/The-Vibe-Company/armada/commit/a052b1846670e4dda14abe27593c3babb4df60fa))

## [14.21.2](https://github.com/The-Vibe-Company/armada/compare/v14.21.1...v14.21.2) (2026-12-07)


### Bug Fixes

* **dashboard:** confirm before reconnecting an active GitHub connection ([#4562](https://github.com/The-Vibe-Company/armada/issues/4562)) ([e16ac5c](https://github.com/The-Vibe-Company/armada/commit/e16ac5c5f95574579071d7d6fcb704f60eb1b4e1))
* **mcp-server:** refresh stale GitHub capability on follow-up turns ([#4561](https://github.com/The-Vibe-Company/armada/issues/4561)) ([ebfc0f1](https://github.com/The-Vibe-Company/armada/commit/ebfc0f1dec3f78e60ae3a65ecff0cadb5f497c84))
* **quota:** drop Claude extra-usage tracking and keep only 5h/7d windows ([#4581](https://github.com/The-Vibe-Company/armada/issues/4581)) ([995fe65](https://github.com/The-Vibe-Company/armada/commit/995fe65fb56d7ccb555e4720a3116e7b0810db87))
* **templates:** report exact body and prompt size limit on oversized requests ([#4583](https://github.com/The-Vibe-Company/armada/issues/4583)) ([97b1f3d](https://github.com/The-Vibe-Company/armada/commit/97b1f3d86b328d30739bf80e4fc0500540a417a5))


### Performance Improvements

* **core:** strip zod and the contract barrel from dashboard client bundles ([#4584](https://github.com/The-Vibe-Company/armada/issues/4584)) ([7489017](https://github.com/The-Vibe-Company/armada/commit/7489017c973d6011e125ef86f78dc336b3e163ce))
* **dashboard:** batch chat streaming and coalesce runtime polling ([#4582](https://github.com/The-Vibe-Company/armada/issues/4582)) ([fd9557f](https://github.com/The-Vibe-Company/armada/commit/fd9557f4c6befe048ce1bc4b63f658141851375e))
* **dashboard:** cut prefetch and defer snapshot and template usage reads ([#4580](https://github.com/The-Vibe-Company/armada/issues/4580)) ([9a5ad60](https://github.com/The-Vibe-Company/armada/commit/9a5ad603bb06f1049b721dcc5d09d02cf21eaac3))
* **dashboard:** split cmdk and heavy dialogs out of shared layout and route bundles ([#4586](https://github.com/The-Vibe-Company/armada/issues/4586)) ([027c4b1](https://github.com/The-Vibe-Company/armada/commit/027c4b165a4835b295c767e0baee887dc35c5f4a))
* **db:** index dashboard reads, scope sandbox metadata, and optimize RLS ([#4576](https://github.com/The-Vibe-Company/armada/issues/4576)) ([f8ef911](https://github.com/The-Vibe-Company/armada/commit/f8ef9119bd7b20683e0afab4a2fe2fb53e3158d0))
* **mcp-server:** eliminate dashboard hot-read query overhead ([#4579](https://github.com/The-Vibe-Company/armada/issues/4579)) ([8c0544c](https://github.com/The-Vibe-Company/armada/commit/8c0544c756c151782cf79f876955e84716b3b0a5))

## [14.21.1](https://github.com/The-Vibe-Company/armada/compare/v14.21.0...v14.21.1) (2026-12-07)


### Bug Fixes

* **core:** lock launch templates FOR SHARE on read and launch paths ([#4556](https://github.com/The-Vibe-Company/armada/issues/4556)) ([2f8347c](https://github.com/The-Vibe-Company/armada/commit/2f8347c8db65087be75b82b4ecb51ebdc188f5ef))
* **mcp-server:** retry Modal launch setup unattempted on 55P03 lock contention ([#4558](https://github.com/The-Vibe-Company/armada/issues/4558)) ([63d3a6c](https://github.com/The-Vibe-Company/armada/commit/63d3a6ce3dac045db175ae6e7a35973ebcf7515b))

## [14.21.0](https://github.com/The-Vibe-Company/armada/compare/v14.20.2...v14.21.0) (2026-12-07)


### Features

* **pricing:** add Google Antigravity and Morph catalog pricing coverage ([#4553](https://github.com/The-Vibe-Company/armada/issues/4553)) ([6f9a2ce](https://github.com/The-Vibe-Company/armada/commit/6f9a2ce1709f400726e3c701a958ddf86e0dafa3))


### Bug Fixes

* **runtime:** capture opencode export via regular file to avoid pipe truncation ([#4550](https://github.com/The-Vibe-Company/armada/issues/4550)) ([2f5e2d3](https://github.com/The-Vibe-Company/armada/commit/2f5e2d37b1746859c85126437111bfacb9eff71d))

## [14.20.2](https://github.com/The-Vibe-Company/armada/compare/v14.20.1...v14.20.2) (2026-12-06)


### Bug Fixes

* **runtime:** keep Claude turns open across background subagents until wakeup finishes ([#4548](https://github.com/The-Vibe-Company/armada/issues/4548)) ([be3f8e0](https://github.com/The-Vibe-Company/armada/commit/be3f8e0198a09059bf69338bf7e69686cab5abdd))

## [14.20.1](https://github.com/The-Vibe-Company/armada/compare/v14.20.0...v14.20.1) (2026-12-06)


### Bug Fixes

* **cli:** show exact reason when exec is refused on application-secret tainted sandboxes ([#4546](https://github.com/The-Vibe-Company/armada/issues/4546)) ([e225d0c](https://github.com/The-Vibe-Company/armada/commit/e225d0c0bf59c473ec02ad043ef210d609d0fc24))
* **runtime:** bump pinned Antigravity CLI to 1.5.25 ([#4544](https://github.com/The-Vibe-Company/armada/issues/4544)) ([c3b550e](https://github.com/The-Vibe-Company/armada/commit/c3b550e5bc6b813a0f6a2ec38815253f7386434b))
* **server:** return 409 conflict instead of 503 dependency_unavailable for tainted exec ([#4545](https://github.com/The-Vibe-Company/armada/issues/4545)) ([37cd8a4](https://github.com/The-Vibe-Company/armada/commit/37cd8a4755d72d86f7993cdc9e3938d5277d66ac))

## [14.20.0](https://github.com/The-Vibe-Company/armada/compare/v14.19.0...v14.20.0) (2026-12-06)


### Features

* **cli:** add --external-ref and --stop-when-work-merged to template launch ([#4542](https://github.com/The-Vibe-Company/armada/issues/4542)) ([af77c0f](https://github.com/The-Vibe-Company/armada/commit/af77c0fe3d63add505e5a6a0ed68df3df0eaa1eb))


### Bug Fixes

* **dashboard:** proxy /api/v1/webhooks through control proxy ([#4541](https://github.com/The-Vibe-Company/armada/issues/4541)) ([07af7cd](https://github.com/The-Vibe-Company/armada/commit/07af7cd07886fb8d0131a91505c6db3e40454e9c))

## [14.19.0](https://github.com/The-Vibe-Company/armada/compare/v14.18.0...v14.19.0) (2026-12-06)


### Features

* **cli:** add Docker wait, external-ref, host retention and MCP launch ([#4535](https://github.com/The-Vibe-Company/armada/issues/4535)) ([60b6731](https://github.com/The-Vibe-Company/armada/commit/60b67312f6d88b5fdd078d72054d0906a328695d))
* **cli:** support macOS Docker host installers and release binaries ([#4529](https://github.com/The-Vibe-Company/armada/issues/4529)) ([08a604f](https://github.com/The-Vibe-Company/armada/commit/08a604ffe94adb165da512275abb1ff140ecab7f))
* **dashboard:** improve Docker launch and observability ([#4533](https://github.com/The-Vibe-Company/armada/issues/4533)) ([d9b8bb0](https://github.com/The-Vibe-Company/armada/commit/d9b8bb061cecb898c35f01fcf7fbc942f628dd38))
* **dashboard:** remove Docker snapshots and show build phase progress ([#4536](https://github.com/The-Vibe-Company/armada/issues/4536)) ([3e16fa4](https://github.com/The-Vibe-Company/armada/commit/3e16fa4eaf421db183092e34ed2984869bfad835))
* **docker-host:** run the host daemon as a macOS launchd user agent ([#4526](https://github.com/The-Vibe-Company/armada/issues/4526)) ([6a3252b](https://github.com/The-Vibe-Company/armada/commit/6a3252b2f3fdf96dba76ed67178b0b7fb386d5bb))
* **docker-host:** support macOS VM headroom and disk floor checks ([#4530](https://github.com/The-Vibe-Company/armada/issues/4530)) ([d5230aa](https://github.com/The-Vibe-Company/armada/commit/d5230aaf6e1bfe7bdcbd2eb6d3f0da333b454987))
* **docker:** fuse allocation and runtime bootstrap ([#4525](https://github.com/The-Vibe-Company/armada/issues/4525)) ([b2b5636](https://github.com/The-Vibe-Company/armada/commit/b2b5636a74bfb893b3efb722017c429e922de3c0))
* **docker:** report additive startup timings and container OOM diagnostics ([#4531](https://github.com/The-Vibe-Company/armada/issues/4531)) ([5e7fad0](https://github.com/The-Vibe-Company/armada/commit/5e7fad030626893d86aaf1a826af10e32a56bcdc))
* **docker:** retire snapshots and collect unused images ([#4521](https://github.com/The-Vibe-Company/armada/issues/4521)) ([c45787a](https://github.com/The-Vibe-Company/armada/commit/c45787ad8a4405ce0caa9c6e14e2db8a33ed2f92))
* **mcp-server:** project Docker OOM diagnostics and launch repos to Sandbox Detail ([#4537](https://github.com/The-Vibe-Company/armada/issues/4537)) ([a651a23](https://github.com/The-Vibe-Company/armada/commit/a651a23f509910ccb0b24b50a79297c631d63bc2))


### Bug Fixes

* **core:** include Docker post-enrolment setup in launch timing ([#4527](https://github.com/The-Vibe-Company/armada/issues/4527)) ([b82b3c2](https://github.com/The-Vibe-Company/armada/commit/b82b3c2cb2b32389dfcbc0413bdd00bbc246ffe9))
* **core:** initialize Docker sandboxes and reuse local helper images ([#4507](https://github.com/The-Vibe-Company/armada/issues/4507)) ([e588003](https://github.com/The-Vibe-Company/armada/commit/e58800302f967e6fc231928bc6997219ae1da0fc))
* **docker-host:** avoid idle retention state rewrites ([#4523](https://github.com/The-Vibe-Company/armada/issues/4523)) ([72932c3](https://github.com/The-Vibe-Company/armada/commit/72932c3145502f7253b3a30ec9697c017b6c0536))
* **docker-host:** compact deleted generations, stop idle state rewrites and free sandboxes before ACK ([#4509](https://github.com/The-Vibe-Company/armada/issues/4509)) ([8315c99](https://github.com/The-Vibe-Company/armada/commit/8315c9975526a45f8f3eca45846d397e303dcfde))
* **docker-host:** decouple telemetry and harden image cleanup ([#4515](https://github.com/The-Vibe-Company/armada/issues/4515)) ([51bbae3](https://github.com/The-Vibe-Company/armada/commit/51bbae3aca00422f77bbbfd0877515a94c0f74b1))
* **docker-host:** dispatch before housekeeping and preserve heartbeats ([#4516](https://github.com/The-Vibe-Company/armada/issues/4516)) ([9e882f5](https://github.com/The-Vibe-Company/armada/commit/9e882f5bfc2b4fb08006caf76fec212023e05a5a))
* **docker-host:** fail closed and abort daemon if lock helper exits ([#4532](https://github.com/The-Vibe-Company/armada/issues/4532)) ([bada424](https://github.com/The-Vibe-Company/armada/commit/bada424396475b53bcbdcc4ca2342caf4290e9ec))
* **docker-host:** prune unreferenced shared executables ([#4519](https://github.com/The-Vibe-Company/armada/issues/4519)) ([6777c61](https://github.com/The-Vibe-Company/armada/commit/6777c614d6b06d81adc6ed5664c6901473b85933))
* **docker-host:** settle fused startup receipts across server rollback ([#4534](https://github.com/The-Vibe-Company/armada/issues/4534)) ([42d94cf](https://github.com/The-Vibe-Company/armada/commit/42d94cf69a23e6a16895e598bb41777b560acc4e))
* **docker-host:** surface failed retired-snapshot image removals ([#4528](https://github.com/The-Vibe-Company/armada/issues/4528)) ([fd3434e](https://github.com/The-Vibe-Company/armada/commit/fd3434e856b17b883f3822c39301990474afa84d))
* **docker-host:** use Engine client for retired-snapshot image GC ([#4538](https://github.com/The-Vibe-Company/armada/issues/4538)) ([137c7ad](https://github.com/The-Vibe-Company/armada/commit/137c7adbcf2b7f1ebcbacce68e3c568a4f0a84e8))
* **docker-host:** withhold macOS automatic admission until VM capacity is verified ([#4539](https://github.com/The-Vibe-Company/armada/issues/4539)) ([d3053ea](https://github.com/The-Vibe-Company/armada/commit/d3053eaad30a21258738bd5713e8d3d15951e114))
* **mcp-server:** harden Docker stop, resume, send, exec and snapshot admission ([#4517](https://github.com/The-Vibe-Company/armada/issues/4517)) ([0072fd4](https://github.com/The-Vibe-Company/armada/commit/0072fd4bf22f0e8c61b4ad66e3bcd6c43c2491d8))
* **mcp-server:** settle late Docker stop ACKs after the stop job fails ([#4520](https://github.com/The-Vibe-Company/armada/issues/4520)) ([1e614d9](https://github.com/The-Vibe-Company/armada/commit/1e614d9f50bf1f49ed4c1fea407da3d4673ffc18))


### Performance Improvements

* **agent-runtime:** cut runtime boot and Git checkout round trips ([#4512](https://github.com/The-Vibe-Company/armada/issues/4512)) ([c736e3d](https://github.com/The-Vibe-Company/armada/commit/c736e3ddbd24784f084e48bc1a16c782cbd59c0e))
* **docker-host:** execute verified artifacts from shared cache ([#4513](https://github.com/The-Vibe-Company/armada/issues/4513)) ([ab57a46](https://github.com/The-Vibe-Company/armada/commit/ab57a46556d5cb262a566910a1fbcb42114553ab))
* **docker-host:** use Engine socket for host probes ([#4522](https://github.com/The-Vibe-Company/armada/issues/4522)) ([5693d59](https://github.com/The-Vibe-Company/armada/commit/5693d59892f69db84e8d8a775df950a1531f3abd))
* **docker-host:** use Engine socket for image GC and inventory ([#4524](https://github.com/The-Vibe-Company/armada/issues/4524)) ([2adc8e8](https://github.com/The-Vibe-Company/armada/commit/2adc8e8bac95a3acbdc0c874fa26da1ad9e7958a))
* **docker-host:** use the Docker Engine socket for machine lifecycle ([#4518](https://github.com/The-Vibe-Company/armada/issues/4518)) ([8cb0e7c](https://github.com/The-Vibe-Company/armada/commit/8cb0e7c00cfb1bb32408629f5626e5569c1e8fbe))
* **docker:** batch host polls and wake launch work on commit ([#4514](https://github.com/The-Vibe-Company/armada/issues/4514)) ([0a0065e](https://github.com/The-Vibe-Company/armada/commit/0a0065e1defc79e63d28b3ec0dec9286b2e76179))
* **docker:** index sandbox-bound host job history ([#4511](https://github.com/The-Vibe-Company/armada/issues/4511)) ([1ec9ae6](https://github.com/The-Vibe-Company/armada/commit/1ec9ae65d63e54501f4befb7cdbda51419590b72))
* **docker:** reuse bounded snapshot build caches ([#4510](https://github.com/The-Vibe-Company/armada/issues/4510)) ([21f5688](https://github.com/The-Vibe-Company/armada/commit/21f56880a000c9c151ff7c0cc1efaab67b86e26f))

## [14.18.0](https://github.com/The-Vibe-Company/armada/compare/v14.17.0...v14.18.0) (2026-12-05)


### Features

* **langfuse:** sync full model catalog pricing and surface unmatched warnings ([#4501](https://github.com/The-Vibe-Company/armada/issues/4501)) ([5446720](https://github.com/The-Vibe-Company/armada/commit/5446720cc4573dcd323c6f687c2a0ad37ca84ec5))
* **langfuse:** upgrade OTLP v4 span fidelity, cost details, hierarchy, and operational scores ([#4505](https://github.com/The-Vibe-Company/armada/issues/4505)) ([7176f5b](https://github.com/The-Vibe-Company/armada/commit/7176f5bc9df473b8619ff43395a87e363df8b65c))


### Bug Fixes

* **agent-runtime:** emit OpenCode protocol diagnostics and retain finalized turn usage ([#4500](https://github.com/The-Vibe-Company/armada/issues/4500)) ([5628051](https://github.com/The-Vibe-Company/armada/commit/5628051e4baf8805e79161e7d687d1ad3a899aac))
* **langfuse:** prevent silent trace drops, scale worker concurrency, and expose diagnostics ([#4504](https://github.com/The-Vibe-Company/armada/issues/4504)) ([e9248cd](https://github.com/The-Vibe-Company/armada/commit/e9248cd7c6f1b5fe67c0c760e4bcbf3ec3039725))

## [14.17.0](https://github.com/The-Vibe-Company/armada/compare/v14.16.1...v14.17.0) (2026-12-05)


### Features

* **core:** upgrade snapshot baseline to v2 with SHA-256-verified uv and pnpm ([#4499](https://github.com/The-Vibe-Company/armada/issues/4499)) ([10cc0ad](https://github.com/The-Vibe-Company/armada/commit/10cc0ade6151dd9e07a9da568a0a32280f027ecf))


### Bug Fixes

* **agent-runtime:** sanitize OpenCode export tokens and preserve turn usage ([#4496](https://github.com/The-Vibe-Company/armada/issues/4496)) ([628e044](https://github.com/The-Vibe-Company/armada/commit/628e044b2a59adc07e9e75626931df63363f8789))
* **langfuse:** preserve tool duration, error status messages, and reused toolCallIds ([#4497](https://github.com/The-Vibe-Company/armada/issues/4497)) ([da844a8](https://github.com/The-Vibe-Company/armada/commit/da844a8798e0489cf215a7c890ba1faf3c1f9464))

## [14.16.1](https://github.com/The-Vibe-Company/armada/compare/v14.16.0...v14.16.1) (2026-12-04)


### Bug Fixes

* **dashboard:** show team quota visibility toggle only on subscription accounts ([#4490](https://github.com/The-Vibe-Company/armada/issues/4490)) ([9e3cb09](https://github.com/The-Vibe-Company/armada/commit/9e3cb09d8b5e95b1c8cd69e356ce71f876ee5b1e))

## [14.16.0](https://github.com/The-Vibe-Company/armada/compare/v14.15.0...v14.16.0) (2026-12-04)


### Features

* **dashboard:** add credit borrow data layer, actions, and launch picker badge ([#4487](https://github.com/The-Vibe-Company/armada/issues/4487)) ([0076d8d](https://github.com/The-Vibe-Company/armada/commit/0076d8dc10a7970bdadcf5c7a8269792fdf7530a))
* **dashboard:** mount team subscriptions and ask-a-friend credit UI on /harness ([#4489](https://github.com/The-Vibe-Company/armada/issues/4489)) ([ed6704e](https://github.com/The-Vibe-Company/armada/commit/ed6704eeb73deedb454546ca7876feba4cc4140c))

## [14.15.0](https://github.com/The-Vibe-Company/armada/compare/v14.14.3...v14.15.0) (2026-12-04)


### Features

* **cli,dashboard:** expose --force and UI override for low-quota launch guard ([#4478](https://github.com/The-Vibe-Company/armada/issues/4478)) ([e35156d](https://github.com/The-Vibe-Company/armada/commit/e35156d2d09f4b49fea9c7e59d35c0b198f5d711))
* **cli,dashboard:** support Z.ai Coding Plan accounts and quota display ([#4481](https://github.com/The-Vibe-Company/armada/issues/4481)) ([53aa8e7](https://github.com/The-Vibe-Company/armada/commit/53aa8e76233820898c64519e775b1159efe7f4bd))
* **core:** add team subscription visibility and credit borrow schema ([#4479](https://github.com/The-Vibe-Company/armada/issues/4479)) ([dc0856f](https://github.com/The-Vibe-Company/armada/commit/dc0856fe354d5c9d087d48202d1db7ae5a0cc659))
* **core:** add Z.ai Coding Plan credential kind and quota schema ([#4477](https://github.com/The-Vibe-Company/armada/issues/4477)) ([9e0e9b0](https://github.com/The-Vibe-Company/armada/commit/9e0e9b029d8a748f70e097e38a905c91020eac3e))
* **launch:** guard new launches below 10% quota with force override ([#4476](https://github.com/The-Vibe-Company/armada/issues/4476)) ([7040393](https://github.com/The-Vibe-Company/armada/commit/7040393b12814892093f057c551a655a9a675280))
* **mcp-server:** add team subscription visibility, credit borrow API and Resend mail ([#4483](https://github.com/The-Vibe-Company/armada/issues/4483)) ([e8e54ad](https://github.com/The-Vibe-Company/armada/commit/e8e54ad50f8cb8e740365cddcccc2d1d508af777))
* **mcp-server:** enforce borrowed credit admission and proportional quota metering ([#4484](https://github.com/The-Vibe-Company/armada/issues/4484)) ([b87adf7](https://github.com/The-Vibe-Company/armada/commit/b87adf7ce1a5ff14de4b1d3318548a27202676fb))
* **mcp-server:** poll Z.ai Coding Plan 5h/7d quota and wire launch admission ([#4480](https://github.com/The-Vibe-Company/armada/issues/4480)) ([decab50](https://github.com/The-Vibe-Company/armada/commit/decab50ce101ca705165d23a2e85472e7412034a))


### Bug Fixes

* **accounts:** allow visibility change when other sandboxes are idle or stopped ([#4474](https://github.com/The-Vibe-Company/armada/issues/4474)) ([ec53260](https://github.com/The-Vibe-Company/armada/commit/ec532603d245f02cb8e627e516ac3b1033b88e79))
* **db:** allow member role change and removal when member owns Docker sandboxes ([#4482](https://github.com/The-Vibe-Company/armada/issues/4482)) ([e288957](https://github.com/The-Vibe-Company/armada/commit/e288957d6aecc495b70c0e0cac39393795ed2562))
* **runtime:** observe Anthropic unified 5h/7d rate-limit headers for Claude OAuth quota ([#4485](https://github.com/The-Vibe-Company/armada/issues/4485)) ([cacd835](https://github.com/The-Vibe-Company/armada/commit/cacd8351239957c334bf59a5cfe9e7f7eb15e5b7))

## [14.14.3](https://github.com/The-Vibe-Company/armada/compare/v14.14.2...v14.14.3) (2026-12-04)


### Bug Fixes

* **quota:** preserve Antigravity 7d window on legacy or partial quota events ([#4472](https://github.com/The-Vibe-Company/armada/issues/4472)) ([7fe7e98](https://github.com/The-Vibe-Company/armada/commit/7fe7e98c04ef940292d8bb0f0faa4f634a6572ac))

## [14.14.2](https://github.com/The-Vibe-Company/armada/compare/v14.14.1...v14.14.2) (2026-12-04)


### Bug Fixes

* **core:** collapse Antigravity quota buckets into a single plan limit window ([#4469](https://github.com/The-Vibe-Company/armada/issues/4469)) ([c31cd99](https://github.com/The-Vibe-Company/armada/commit/c31cd99e3ccc5bb611bb83a090ef593d6557e400))
* **quota:** track Antigravity 5h and weekly limits and label Codex durations ([#4471](https://github.com/The-Vibe-Company/armada/issues/4471)) ([3421105](https://github.com/The-Vibe-Company/armada/commit/34211059b6ec53d1b4b1d00e1bbd090e66fefcd5))

## [14.14.1](https://github.com/The-Vibe-Company/armada/compare/v14.14.0...v14.14.1) (2026-12-04)


### Bug Fixes

* **agent-runtime:** send Antigravity User-Agent header on quota probe ([#4467](https://github.com/The-Vibe-Company/armada/issues/4467)) ([1982b9c](https://github.com/The-Vibe-Company/armada/commit/1982b9c0dd104bd9bf3b9559c84e6c856ef5580e))

## [14.14.0](https://github.com/The-Vibe-Company/armada/compare/v14.13.0...v14.14.0) (2026-12-03)


### Features

* **agent-runtime:** add Antigravity quota probe and ACP exhaustion ([#4463](https://github.com/The-Vibe-Company/armada/issues/4463)) ([e8d44ed](https://github.com/The-Vibe-Company/armada/commit/e8d44edd1da87ad5ac88f421bd6fed716f0f59bc))
* **agent-runtime:** capture Claude rate_limit_event and plan exhaustion ([#4459](https://github.com/The-Vibe-Company/armada/issues/4459)) ([4ec40c4](https://github.com/The-Vibe-Company/armada/commit/4ec40c47dd13c6d8cdf50b2fe052c6beeb95f44d))
* **cli:** show subscription quota in account ls and document quota tracking ([#4464](https://github.com/The-Vibe-Company/armada/issues/4464)) ([069e842](https://github.com/The-Vibe-Company/armada/commit/069e842d2c3003b4f39583a23483e6e84b9ca926))
* **core:** add account_quota schema and shared quota model ([#4458](https://github.com/The-Vibe-Company/armada/issues/4458)) ([5bc6ded](https://github.com/The-Vibe-Company/armada/commit/5bc6ded5bc33858745a00d414b631222c4747ecd))
* **dashboard:** show subscription quota on /harness cards and details drawer ([#4465](https://github.com/The-Vibe-Company/armada/issues/4465)) ([f859491](https://github.com/The-Vibe-Company/armada/commit/f859491328080572e4f896384f4f58b48af6a6ae))
* **mcp-server:** persist subscription quota snapshots and expose via creds/list ([#4462](https://github.com/The-Vibe-Company/armada/issues/4462)) ([2ae9a2c](https://github.com/The-Vibe-Company/armada/commit/2ae9a2c2c42c822f381fe8be5e48a69ea371db72))

## [14.13.0](https://github.com/The-Vibe-Company/armada/compare/v14.12.0...v14.13.0) (2026-12-02)


### Features

* **mcp-server:** export canonical GitHub repo_url in Langfuse traces ([#4456](https://github.com/The-Vibe-Company/armada/issues/4456)) ([7028039](https://github.com/The-Vibe-Company/armada/commit/7028039aa7d84c1cfc4421ed136d4e78afd53bee))

## [14.12.0](https://github.com/The-Vibe-Company/armada/compare/v14.11.0...v14.12.0) (2026-11-30)


### Features

* **mcp-server:** add batched retention pruners for outputs and jobs ([#4452](https://github.com/The-Vibe-Company/armada/issues/4452)) ([c179c62](https://github.com/The-Vibe-Company/armada/commit/c179c62d2bc928aee02caaad300bf694ae3d8137))
* **mcp-server:** prune expired sandbox runtime history in batches ([#4451](https://github.com/The-Vibe-Company/armada/issues/4451)) ([5fffe3a](https://github.com/The-Vibe-Company/armada/commit/5fffe3a19dc42caebb5805542c64b3f146b8fe76))
* **mcp-server:** wire retention pruners, config env vars, and docs ([#4454](https://github.com/The-Vibe-Company/armada/issues/4454)) ([dbee6da](https://github.com/The-Vibe-Company/armada/commit/dbee6dafffc8cb12c5ff9cf5e568284042883329))

## [14.11.0](https://github.com/The-Vibe-Company/armada/compare/v14.10.0...v14.11.0) (2026-11-30)


### Features

* **cli:** add armada account visibility command ([#4447](https://github.com/The-Vibe-Company/armada/issues/4447)) ([f828f35](https://github.com/The-Vibe-Company/armada/commit/f828f35cbb7d86b997946cf852ca32c200c07970))
* **core:** update model account visibility rules and vault API ([#4448](https://github.com/The-Vibe-Company/armada/issues/4448)) ([a09b177](https://github.com/The-Vibe-Company/armada/commit/a09b177dad5dd40dce18f0c946a81fc1118add32))
* **dashboard:** add model account visibility switching ([#4449](https://github.com/The-Vibe-Company/armada/issues/4449)) ([4e6f875](https://github.com/The-Vibe-Company/armada/commit/4e6f8758b566e9881c57f3784702c22d87415f42))
* **mcp-server:** export user email and breakdown metadata on Langfuse spans ([#4445](https://github.com/The-Vibe-Company/armada/issues/4445)) ([55c1910](https://github.com/The-Vibe-Company/armada/commit/55c1910f5e0ba20f1dd1c6df78271f1b48838167))

## [14.10.0](https://github.com/The-Vibe-Company/armada/compare/v14.9.1...v14.10.0) (2026-11-28)


### Features

* **dashboard:** add Langfuse model pricing status and override UI ([#4443](https://github.com/The-Vibe-Company/armada/issues/4443)) ([2a3801e](https://github.com/The-Vibe-Company/armada/commit/2a3801ea0bef3296659dd27a74f88f692a4d9ac5))
* **mcp-server:** add Langfuse model pricing admin routes and auto-sync ([#4444](https://github.com/The-Vibe-Company/armada/issues/4444)) ([9703066](https://github.com/The-Vibe-Company/armada/commit/970306667aa2197dd05b45ee12a0b261c517b3cd))
* **mcp-server:** add Langfuse model pricing sync contract and fix Antigravity reasoning usage ([#4441](https://github.com/The-Vibe-Company/armada/issues/4441)) ([f66bfba](https://github.com/The-Vibe-Company/armada/commit/f66bfba28e17af80406f5bca109c9510adfc6ffb))

## [14.9.1](https://github.com/The-Vibe-Company/armada/compare/v14.9.0...v14.9.1) (2026-11-27)


### Bug Fixes

* **agent-runtime:** support ACP thought_level config option for Antigravity ([#4439](https://github.com/The-Vibe-Company/armada/issues/4439)) ([7dc9cbd](https://github.com/The-Vibe-Company/armada/commit/7dc9cbd1c38fed04112aed090075290450257518))
* **catalog:** use Antigravity 1.5.13 base models with reasoning effort ([#4438](https://github.com/The-Vibe-Company/armada/issues/4438)) ([e7c518e](https://github.com/The-Vibe-Company/armada/commit/e7c518e315a5d73fc2adc96b8b4028cfc9b80d97))

## [14.9.0](https://github.com/The-Vibe-Company/armada/compare/v14.8.0...v14.9.0) (2026-11-27)


### Features

* **cli:** support multi-org GitHub installations and --no-wait in account commands ([#4433](https://github.com/The-Vibe-Company/armada/issues/4433)) ([f6420a2](https://github.com/The-Vibe-Company/armada/commit/f6420a2326cdd9d381e323ded4fcf178cd8f35c5))
* **core:** add multi-org GitHub contracts, repo discovery, and scoped snapshot tokens ([#4430](https://github.com/The-Vibe-Company/armada/issues/4430)) ([f34a25c](https://github.com/The-Vibe-Company/armada/commit/f34a25cd55f193360c80f2a0c3e59a706ee59cfa))
* **dashboard:** add org-grouped GitHub repository picker ([#4436](https://github.com/The-Vibe-Company/armada/issues/4436)) ([84a1d36](https://github.com/The-Vibe-Company/armada/commit/84a1d360a6332eda948588fb8212aa6189df69c4))
* **dashboard:** support multi-org GitHub sync and non-disruptive org connect ([#4434](https://github.com/The-Vibe-Company/armada/issues/4434)) ([6ba03ba](https://github.com/The-Vibe-Company/armada/commit/6ba03ba494f68a0617de0c0d633c0040a0697210))
* **mcp-server:** add multi-org GitHub repos route, status sync, and stateful CLI install ([#4432](https://github.com/The-Vibe-Company/armada/issues/4432)) ([f6ca104](https://github.com/The-Vibe-Company/armada/commit/f6ca104c0033b1e3f51d7093e9a25047bb33b147))


### Bug Fixes

* **mcp-server:** make multi-kind jobs runner claim test deterministic ([#4428](https://github.com/The-Vibe-Company/armada/issues/4428)) ([f9f8bdb](https://github.com/The-Vibe-Company/armada/commit/f9f8bdba0b0b42042e8e71a7ecccca23e7a4e63b))
* **mcp-server:** mint per-org scoped tokens for Docker snapshots ([#4431](https://github.com/The-Vibe-Company/armada/issues/4431)) ([e9f0da8](https://github.com/The-Vibe-Company/armada/commit/e9f0da81b3a346573424cb87869e96405aa38044))

## [14.8.0](https://github.com/The-Vibe-Company/armada/compare/v14.7.0...v14.8.0) (2026-11-26)


### Features

* **cli:** add parent .armada/sandbox lookup, armada org use, compact ls, smart prompt, SSE events -f, and scoped completions ([#4410](https://github.com/The-Vibe-Company/armada/issues/4410)) ([7af2744](https://github.com/The-Vibe-Company/armada/commit/7af27446fdebbefe2b67371ba1f05010b849b784))


### Bug Fixes

* **dashboard:** keep terminal PTY alive on hide, persist chat drafts, add live sandboxes to Cmd+K, and optimize bundle ([#4411](https://github.com/The-Vibe-Company/armada/issues/4411)) ([74ef850](https://github.com/The-Vibe-Company/armada/commit/74ef8503a7046bf5a5434da3808e98f50136808f))
* **dashboard:** update landing/login quickstart to current providers and remove blocking SSR waterfalls ([#4408](https://github.com/The-Vibe-Company/armada/issues/4408)) ([e2117e8](https://github.com/The-Vibe-Company/armada/commit/e2117e8ac6e32115d678999917a04054f2a29401))
* **ios:** observe scenePhase in SandboxConversationView for instant SSE reconnect and add sandbox search ([#4406](https://github.com/The-Vibe-Company/armada/issues/4406)) ([0115940](https://github.com/The-Vibe-Company/armada/commit/011594041ee2b77c2a081793f0ea56a483fac05d))
* **mcp-server:** fix install-host.sh preflight/multi-server bugs and expedite pr_scan for Langfuse pr_linked ([#4412](https://github.com/The-Vibe-Company/armada/issues/4412)) ([9026c83](https://github.com/The-Vibe-Company/armada/commit/9026c830cfa0f1cd44bc28ec0245c4e53358bed7))


### Performance Improvements

* **mcp-server:** eliminate redundant DB round-trips in runtime-github, runtime-followup, modal-launch, and docker-launch ([#4409](https://github.com/The-Vibe-Company/armada/issues/4409)) ([5591e29](https://github.com/The-Vibe-Company/armada/commit/5591e2993eac2969f2798b216b3e8d1c8f8d7ac5))

## [14.7.0](https://github.com/The-Vibe-Company/armada/compare/v14.6.0...v14.7.0) (2026-11-26)


### Features

* **dashboard:** redesign sandboxes explorer filter bar, scope/state separation and live sync ([#4378](https://github.com/The-Vibe-Company/armada/issues/4378)) ([3cfb224](https://github.com/The-Vibe-Company/armada/commit/3cfb22498106f7eb08a0bc643860c76d83f1a03f))
* **dashboard:** redesign sandboxes list rows, inline signals, quick actions and keyboard nav ([#4388](https://github.com/The-Vibe-Company/armada/issues/4388)) ([c5c30c6](https://github.com/The-Vibe-Company/armada/commit/c5c30c64cb142de03478c4940fa5db3c64917fe3))


### Bug Fixes

* **auth:** unblock Chromium MCP OAuth redirects, login providers, and refresh resource ([#4380](https://github.com/The-Vibe-Company/armada/issues/4380)) ([a9f6960](https://github.com/The-Vibe-Company/armada/commit/a9f6960d55939011e6d0c448098f0feb9848b630))
* **cli:** fix machine-mode errors, api error passthrough, rm guard, and new flag validation ([#4379](https://github.com/The-Vibe-Company/armada/issues/4379)) ([0376831](https://github.com/The-Vibe-Company/armada/commit/0376831626b6c878b3f486ab6e747c4314754d1c))
* **cli:** polish --help, automaticJson, --org resolution, table alignment, and relay UX ([#4390](https://github.com/The-Vibe-Company/armada/issues/4390)) ([74ad848](https://github.com/The-Vibe-Company/armada/commit/74ad84892a70da4e3469cd5852470f05dd6893b9))
* **core:** allow dashboard proxy for sandbox relay-ticket mint ([#4375](https://github.com/The-Vibe-Company/armada/issues/4375)) ([4705349](https://github.com/The-Vibe-Company/armada/commit/47053493cf7a76dbaadb2fb2753ffabc965a6016))
* **dashboard:** proxy relay-ticket, fix preview popup blocker, deduplicate list-turns, and add error boundaries ([#4384](https://github.com/The-Vibe-Company/armada/issues/4384)) ([a140716](https://github.com/The-Vibe-Company/armada/commit/a140716779fdfe57009ccb6a7bea8ab3adf0c06f))
* **dashboard:** restore page subtitles, guide first-run onboarding, and unify Variables/Secrets/MCP copy ([#4393](https://github.com/The-Vibe-Company/armada/issues/4393)) ([6c186cb](https://github.com/The-Vibe-Company/armada/commit/6c186cb10ba24555c8dbcb204a4dd901646fd402))
* **mcp-gateway:** support POST fallback on 405 discovery and optional OAuth expires_in ([#4387](https://github.com/The-Vibe-Company/armada/issues/4387)) ([8ac46b9](https://github.com/The-Vibe-Company/armada/commit/8ac46b9e77517beba440b4646b721b0af60f5f93))
* **mcp-server:** add relay client keepalive, fix preview bridge leak, and fix Langfuse tokens and diagnostics ([#4381](https://github.com/The-Vibe-Company/armada/issues/4381)) ([09e08ca](https://github.com/The-Vibe-Company/armada/commit/09e08cac9c73ff2c1b786f4da5aa7c120483e6cb))
* **mcp-server:** remove shadowed /api/v1/mcp handler, fix invalidation poller, and add /mcp CORS ([#4391](https://github.com/The-Vibe-Company/armada/issues/4391)) ([e1c2866](https://github.com/The-Vibe-Company/armada/commit/e1c2866b6af56e21cf44aafde1c06f8fa0642920))
* **sdk:** export missing types, fix wait/exec timeout budget, wrap Zod errors, and set JSON content-type ([#4383](https://github.com/The-Vibe-Company/armada/issues/4383)) ([a41567a](https://github.com/The-Vibe-Company/armada/commit/a41567ad66475ac824ce4d73004a3e531eaa2474))


### Performance Improvements

* **agent-runtime:** eliminate harness re-hashing, Codex per-token I/O, and fix ACP/PTY bugs ([#4382](https://github.com/The-Vibe-Company/armada/issues/4382)) ([89fd9d5](https://github.com/The-Vibe-Company/armada/commit/89fd9d5e80ffcec026c45ca3a5bf2c2121fa8eaf))
* **core:** skip redundant docker container updates/inspects and non-blocking bootstrap progress ([#4385](https://github.com/The-Vibe-Company/armada/issues/4385)) ([3c4f52d](https://github.com/The-Vibe-Company/armada/commit/3c4f52dcac4673b8fa079a4da9a2b4ebf395d73b))
* **docker-host:** avoid double runtime read and warm shared artifacts before bootstrap ([#4389](https://github.com/The-Vibe-Company/armada/issues/4389)) ([3952594](https://github.com/The-Vibe-Company/armada/commit/39525943dfe1fdbbe5d6b429614ab0783a0728fc))
* **mcp-server:** cut idle DB polling in runtime-sockets, commands, SSE, webhooks, and idle worker ([#4392](https://github.com/The-Vibe-Company/armada/issues/4392)) ([72ac4b4](https://github.com/The-Vibe-Company/armada/commit/72ac4b46123f9cff3be02ff2aedd88f515b9a4ab))
* **mcp-server:** eliminate Modal resume flock storms, enrolment dead air, and Docker GitHub polling ([#4386](https://github.com/The-Vibe-Company/armada/issues/4386)) ([ca8d10d](https://github.com/The-Vibe-Company/armada/commit/ca8d10d76f6a6c36bad5c11ca21a0b4bd8be21cd))
* **provider-modal:** mount shared artifact volume and reuse app and sandbox handles ([#4376](https://github.com/The-Vibe-Company/armada/issues/4376)) ([365211e](https://github.com/The-Vibe-Company/armada/commit/365211ed4370db77ca998953a976219a5f05fb11))

## [14.6.0](https://github.com/The-Vibe-Company/armada/compare/v14.5.0...v14.6.0) (2026-11-26)


### Features

* **agent-runtime:** add outbound relay client with native PTY and loopback TCP ([#4350](https://github.com/The-Vibe-Company/armada/issues/4350)) ([a18f518](https://github.com/The-Vibe-Company/armada/commit/a18f5182a584d12d26afa0777554a7666a6f376e))
* **cli:** add armada shell and armada port-forward commands ([#4351](https://github.com/The-Vibe-Company/armada/issues/4351)) ([4468a0d](https://github.com/The-Vibe-Company/armada/commit/4468a0d66856c26de571c502da950f0a71f03780))
* **core:** define relay binary wire protocol and control contract ([#4347](https://github.com/The-Vibe-Company/armada/issues/4347)) ([eab4d3f](https://github.com/The-Vibe-Company/armada/commit/eab4d3ffebbf03ee0d4c64575e0efc698e03d125))
* **dashboard:** add interactive terminal dock and port preview to sandbox detail ([#4353](https://github.com/The-Vibe-Company/armada/issues/4353)) ([862e74a](https://github.com/The-Vibe-Company/armada/commit/862e74aafe72ac900fa0ba4d0732f12c50a9325d))
* **mcp-server:** add authenticated HTTP and WebSocket port preview proxy ([#4352](https://github.com/The-Vibe-Company/armada/issues/4352)) ([d484937](https://github.com/The-Vibe-Company/armada/commit/d4849371c930bf51bc395210ab19b5cc4335709f))
* **mcp-server:** add relay hub, runtime/client WebSockets and ticket auth ([#4349](https://github.com/The-Vibe-Company/armada/issues/4349)) ([1c29853](https://github.com/The-Vibe-Company/armada/commit/1c29853667bf1e2060cc8b8e0b1fc55442c9e3a9))

## [14.5.0](https://github.com/The-Vibe-Company/armada/compare/v14.4.1...v14.5.0) (2026-11-25)


### Features

* **dashboard:** add T3-Code-grade streaming markdown, code copy, stable auto-scroll and composer shortcuts ([#4339](https://github.com/The-Vibe-Company/armada/issues/4339)) ([a8c6f97](https://github.com/The-Vibe-Company/armada/commit/a8c6f978607f95cd41f28033cb0d72fafe5086d5))
* **dashboard:** consume inline SSE events, add 0ms optimistic send/steer and LRU thread cache ([#4337](https://github.com/The-Vibe-Company/armada/issues/4337)) ([4186252](https://github.com/The-Vibe-Company/armada/commit/41862529de42c9b5b2a277d3874d10f189bc615e))
* **dashboard:** show executed model instead of raw default alias ([#4332](https://github.com/The-Vibe-Company/armada/issues/4332)) ([52c1e6b](https://github.com/The-Vibe-Company/armada/commit/52c1e6b0da8bb7beab2dfda909bdc647019b8c87))
* **ios:** stream live inline SSE events and add 0ms optimistic working state ([#4335](https://github.com/The-Vibe-Company/armada/issues/4335)) ([8c50fa6](https://github.com/The-Vibe-Company/armada/commit/8c50fa610f0daaff3d3d2598d0b05e0b03388c9a))
* **mcp-server:** rich fleet Langfuse OTLP v4 traces, PR/repo linking, and turn scores ([#4336](https://github.com/The-Vibe-Company/armada/issues/4336)) ([eb2d7b2](https://github.com/The-Vibe-Company/armada/commit/eb2d7b273e51d19b467829a2e33e8575582b8911))


### Bug Fixes

* **agent-runtime:** emit resolved ACP model on Antigravity turns and messages ([#4333](https://github.com/The-Vibe-Company/armada/issues/4333)) ([338fa6c](https://github.com/The-Vibe-Company/armada/commit/338fa6c02e65d42fcede5c85191565d7b1dc94d4))
* **dashboard:** allow Bearer auth on GET /api/v1/events proxy so iOS and SDK SSE clients are not signed out ([#4340](https://github.com/The-Vibe-Company/armada/issues/4340)) ([7f29de7](https://github.com/The-Vibe-Company/armada/commit/7f29de7dc8691665851a60c7cf6250003cadd1b6))

## [14.4.1](https://github.com/The-Vibe-Company/armada/compare/v14.4.0...v14.4.1) (2026-11-25)


### Bug Fixes

* **dashboard:** prevent pulsing Working halo clipping on /sandboxes rows and sibling status cells ([#4315](https://github.com/The-Vibe-Company/armada/issues/4315)) ([bef9d61](https://github.com/The-Vibe-Company/armada/commit/bef9d61d95bb7e8d9cda70bd223f8ccac0dd66c0))
* **github:** sandbox GitHub credentials not renewed after a long turn or resume ([#4317](https://github.com/The-Vibe-Company/armada/issues/4317)) ([6eded4f](https://github.com/The-Vibe-Company/armada/commit/6eded4fe11639601fa862cfdfbad48f6bd8046f1))
* **runtime:** bound ACP retained long tool titles per turn ([#4314](https://github.com/The-Vibe-Company/armada/issues/4314)) ([c198665](https://github.com/The-Vibe-Company/armada/commit/c198665ee45c2de4334fadaa8afa9fa271bb57f9))

## [14.4.0](https://github.com/The-Vibe-Company/armada/compare/v14.3.0...v14.4.0) (2026-11-25)


### Features

* **ios:** open Discussion first on sandbox tap, add Details sheet, live Working badges, and steer/interrupt ([#4308](https://github.com/The-Vibe-Company/armada/issues/4308)) ([d87e88b](https://github.com/The-Vibe-Company/armada/commit/d87e88ba2466bf21e212b16b719ff7592ca734f7))


### Performance Improvements

* **ios:** fast discussion load via coalesced tail reads, background link detection, off-actor decode, and state caching ([#4310](https://github.com/The-Vibe-Company/armada/issues/4310)) ([33c9e3c](https://github.com/The-Vibe-Company/armada/commit/33c9e3cc63372aac34336cca6fbcf16832ff86f1))

## [14.3.0](https://github.com/The-Vibe-Company/armada/compare/v14.2.2...v14.3.0) (2026-11-25)


### Features

* **catalog:** add Antigravity 1.5.13 Gemini 4 Neon/Hydrogen/Argon/Carbon models to model-overlay.json ([#4295](https://github.com/The-Vibe-Company/armada/issues/4295)) ([349eb17](https://github.com/The-Vibe-Company/armada/commit/349eb17d16b3822d0f7a2e818f7d23708d6e1fc7))


### Bug Fixes

* **dashboard:** show pulsing Working status accurately across list rows, sidebar fleet, and thread header ([#4307](https://github.com/The-Vibe-Company/armada/issues/4307)) ([36c59c7](https://github.com/The-Vibe-Company/armada/commit/36c59c7c9461db3a828a6420d9cf720708ac0259))
* **ios:** align ArmadaKit contracts, resume admission, launch receipts, provider filtering, and account identity ([#4306](https://github.com/The-Vibe-Company/armada/issues/4306)) ([8daf51b](https://github.com/The-Vibe-Company/armada/commit/8daf51bf58ba3866bab632fa4750115c87f070d3))
* **server:** return provider in sandbox/status, proxy sandbox/list-turns, and coalesce delta log chunks for fast mobile discussion load ([#4305](https://github.com/The-Vibe-Company/armada/issues/4305)) ([f9c1ae1](https://github.com/The-Vibe-Company/armada/commit/f9c1ae1629797ed3c36340c4c1dbeb7698dc8475))


### Performance Improvements

* **dashboard:** stop downloading all historical deleted sandboxes on every /sandboxes load ([#4304](https://github.com/The-Vibe-Company/armada/issues/4304)) ([a7a6b8d](https://github.com/The-Vibe-Company/armada/commit/a7a6b8d1537394763be47c3d7da2114b12f6dc7d))

## [14.2.2](https://github.com/The-Vibe-Company/armada/compare/v14.2.1...v14.2.2) (2026-11-25)


### Bug Fixes

* **runtime:** bound ACP and journal tool.name/id to 256 chars so long commands never jam /api/runtime/events with HTTP 400 ([#4293](https://github.com/The-Vibe-Company/armada/issues/4293)) ([25cfc43](https://github.com/The-Vibe-Company/armada/commit/25cfc43f6bda63c9c586556109f59a9bbb7e0077))

## [14.2.1](https://github.com/The-Vibe-Company/armada/compare/v14.2.0...v14.2.1) (2026-11-25)


### Bug Fixes

* **antigravity:** accept Go oauth2 token fields and write auth_method consumer for antigravity 1.5.13 ([#4288](https://github.com/The-Vibe-Company/armada/issues/4288)) ([47d95a8](https://github.com/The-Vibe-Company/armada/commit/47d95a8e2a4a1fc71579b02b2fa0f9d452c918e1))

## [14.2.0](https://github.com/The-Vibe-Company/armada/compare/v14.1.0...v14.2.0) (2026-11-25)


### Features

* **dashboard:** add native CatalogGrid/DataTable to ResourceBrowser, delete CSS hacks, lazy-mount drawers, and stream TemplateUsage ([#4284](https://github.com/The-Vibe-Company/armada/issues/4284)) ([708b0e9](https://github.com/The-Vibe-Company/armada/commit/708b0e98dd091b6e5c0b0aa4cbd45d88738fa35f))
* **dashboard:** overhaul /sandboxes with merged enrichment query, Radix filter popover, and clean dense rows ([#4285](https://github.com/The-Vibe-Company/armada/issues/4285)) ([6044ee6](https://github.com/The-Vibe-Company/armada/commit/6044ee658e70df250f9077aeb6357380c4e0472e))
* **dashboard:** polish Models, Machines, Org/Langfuse, and Settings cards, lazy drawers, and SPA links ([#4278](https://github.com/The-Vibe-Company/armada/issues/4278)) ([c7be6a5](https://github.com/The-Vibe-Company/armada/commit/c7be6a552c0be028c2c741643e181b121753d6c7))
* **dashboard:** redesign App Shell IA, OrgSwitcher, compact 48px mobile bar, and portal-free PageHeader ([#4286](https://github.com/The-Vibe-Company/armada/issues/4286)) ([4848b57](https://github.com/The-Vibe-Company/armada/commit/4848b57a9ca0101818800ef0ee10fd522625d316))
* **dashboard:** redesign sandbox workspace with optimistic chat, adaptive polling, and zero-CLS inspector ([#4282](https://github.com/The-Vibe-Company/armada/issues/4282)) ([a293a0d](https://github.com/The-Vibe-Company/armada/commit/a293a0dc56308f77fde55e5e95183336bb352a2f))


### Performance Improvements

* **dashboard:** overhaul shell speed, design tokens, radii, motion craft, and lazy launch modal ([#4279](https://github.com/The-Vibe-Company/armada/issues/4279)) ([bd05167](https://github.com/The-Vibe-Company/armada/commit/bd0516770de1c066a33aee6ee018661922034efc))

## [14.1.0](https://github.com/The-Vibe-Company/armada/compare/v14.0.0...v14.1.0) (2026-11-25)


### Features

* **docker-host:** the host daemon updates itself to the server's release ([#4252](https://github.com/The-Vibe-Company/armada/issues/4252)) ([8dc21b0](https://github.com/The-Vibe-Company/armada/commit/8dc21b011d2803b808b47fb3018ea1712e91c179))
* **docker-host:** the host daemon updates itself to the server's release ([#4263](https://github.com/The-Vibe-Company/armada/issues/4263)) ([1fd3b44](https://github.com/The-Vibe-Company/armada/commit/1fd3b44e032080672f3b64c9556e687d813bdbc3))


### Bug Fixes

* **dashboard:** remove duplicate Launch a sandbox button on mobile and align phone /variables E2E ([#4261](https://github.com/The-Vibe-Company/armada/issues/4261)) ([4fe9d87](https://github.com/The-Vibe-Company/armada/commit/4fe9d87cde6e7f2c04648d3ed18f2bee6f21e1e9))


### Performance Improvements

* **launch:** cut sequential SQL in launch admission ([#4251](https://github.com/The-Vibe-Company/armada/issues/4251)) ([5d548e7](https://github.com/The-Vibe-Company/armada/commit/5d548e7f2fb67897c02a814f5b3e6606813e72f2))

## [14.0.0](https://github.com/The-Vibe-Company/armada/compare/v13.0.0...v14.0.0) (2026-11-25)


### ⚠ BREAKING CHANGES

* **launch:** delete the synchronous launch path and bespoke launch workers ([#4248](https://github.com/The-Vibe-Company/armada/issues/4248))

### Features

* **lifecycle:** resume runs as a job ([#4211](https://github.com/The-Vibe-Company/armada/issues/4211)) ([dbaf283](https://github.com/The-Vibe-Company/armada/commit/dbaf2831250c2dacdae7a2830163b721fc90112d))
* **lifecycle:** resume runs as a job ([#4222](https://github.com/The-Vibe-Company/armada/issues/4222)) ([779413d](https://github.com/The-Vibe-Company/armada/commit/779413d6c7a61c2225cc1e24860f9d4c9ce4d1ad))
* **lifecycle:** resume runs as a job ([#4244](https://github.com/The-Vibe-Company/armada/issues/4244)) ([bc9cdf3](https://github.com/The-Vibe-Company/armada/commit/bc9cdf3e9e1d253529f6be79b4c6a912d6dc1c8e))


### Bug Fixes

* **dashboard:** fix mobile shell SSR double-mount and responsive tables, grids, and popovers ([#4235](https://github.com/The-Vibe-Company/armada/issues/4235)) ([ae80475](https://github.com/The-Vibe-Company/armada/commit/ae804754fd0b4940f92f88ad88cf5162d3107186))
* **github:** sandbox GitHub credentials not renewed after a long turn or resume ([#4220](https://github.com/The-Vibe-Company/armada/issues/4220)) ([3876b64](https://github.com/The-Vibe-Company/armada/commit/3876b64fa1ebccbd7bc525d9e5e816e13c009232))
* **lifecycle:** surface confirmed Docker stop retention loss ([#4217](https://github.com/The-Vibe-Company/armada/issues/4217)) ([7dbf599](https://github.com/The-Vibe-Company/armada/commit/7dbf599eb692c21ca1ad963aa28eff9fb1814624))
* **server:** advertise Boat template MCP proof for effective runtime placement ([#4225](https://github.com/The-Vibe-Company/armada/issues/4225)) ([8c4db98](https://github.com/The-Vibe-Company/armada/commit/8c4db9878309cdbc3a66981b9d6f59312b83d5e2))


### Performance Improvements

* **dashboard:** eliminate SSR waterfalls, N+1 account query, and unrendered sandbox-detail fetch ([#4236](https://github.com/The-Vibe-Company/armada/issues/4236)) ([5bb054a](https://github.com/The-Vibe-Company/armada/commit/5bb054a1e3db158602cea5b34b0a67d3bc188156))
* **dashboard:** stop downloading all historical deleted sandboxes on every /sandboxes load ([#4243](https://github.com/The-Vibe-Company/armada/issues/4243)) ([f5dc68e](https://github.com/The-Vibe-Company/armada/commit/f5dc68ec6befd27af82deaeb1607c3394612b83f))
* **dashboard:** stream dialog-only data on /snapshots and hoist shared TooltipProvider ([#4239](https://github.com/The-Vibe-Company/armada/issues/4239)) ([f6dbcd3](https://github.com/The-Vibe-Company/armada/commit/f6dbcd3417113e8a2450d8179101f6b7d1726277))
* **launch:** cut sequential SQL in launch admission ([#4224](https://github.com/The-Vibe-Company/armada/issues/4224)) ([0f2f8ee](https://github.com/The-Vibe-Company/armada/commit/0f2f8ee81c5fe5f761862e7def71a8a615382062))
* **launch:** cut sequential SQL in launch admission ([#4241](https://github.com/The-Vibe-Company/armada/issues/4241)) ([cca0f20](https://github.com/The-Vibe-Company/armada/commit/cca0f20ee86c38a8c36645866e32cd795b797b6c))
* **launch:** cut sequential SQL in launch admission ([#4246](https://github.com/The-Vibe-Company/armada/issues/4246)) ([7d1663e](https://github.com/The-Vibe-Company/armada/commit/7d1663e99c5e66b0167d286014b3e12a5ca7778a))


### Code Refactoring

* **launch:** delete the synchronous launch path and bespoke launch workers ([#4248](https://github.com/The-Vibe-Company/armada/issues/4248)) ([273e0f9](https://github.com/The-Vibe-Company/armada/commit/273e0f95d4ea44663e5c0a95e1796b10e9c2f7b8))

## [13.0.0](https://github.com/The-Vibe-Company/armada/compare/v12.0.0...v13.0.0) (2026-11-25)


### ⚠ BREAKING CHANGES

* **architecture:** native counter to zero; delete the drain script and the frozen-path rules ([#4112](https://github.com/The-Vibe-Company/armada/issues/4112))

### Features

* **accounts:** one-step Antigravity Google sign-in from the CLI ([#4136](https://github.com/The-Vibe-Company/armada/issues/4136)) ([96598eb](https://github.com/The-Vibe-Company/armada/commit/96598eb76a172510e160ff4eae99c98fb14f4b2a))
* **dashboard:** connect an Antigravity account in the model-account dialog ([#4137](https://github.com/The-Vibe-Company/armada/issues/4137)) ([a44e559](https://github.com/The-Vibe-Company/armada/commit/a44e5599b8c4597a10841301c7640d55945ec815))
* **harness:** admit and deliver Antigravity launches on Modal and Docker ([#4134](https://github.com/The-Vibe-Company/armada/issues/4134)) ([e641358](https://github.com/The-Vibe-Company/armada/commit/e64135894075a720cf19eebc07955bddf99107b4))
* **launch:** Boat launch runs as the same launch job ([#4152](https://github.com/The-Vibe-Company/armada/issues/4152)) ([2f45a86](https://github.com/The-Vibe-Company/armada/commit/2f45a869d79bfbc6b2480091c859d4a245f445d1))
* **lifecycle:** stop runs as a job (capture outputs, then stop the machine) ([#4157](https://github.com/The-Vibe-Company/armada/issues/4157)) ([adb336f](https://github.com/The-Vibe-Company/armada/commit/adb336f3f75fa0f1abfe586b733007f48aeeeaa5))


### Bug Fixes

* **boat:** owner stop stuck in stopping when snapshot verifiedAt precedes stoppedAt (regression after [#3904](https://github.com/The-Vibe-Company/armada/issues/3904)) ([#4124](https://github.com/The-Vibe-Company/armada/issues/4124)) ([7b7a5fd](https://github.com/The-Vibe-Company/armada/commit/7b7a5fd118137b77237756f3029537e52fe057cc))
* **dashboard:** project sandbox readiness after launch setup ([#4128](https://github.com/The-Vibe-Company/armada/issues/4128)) ([c332bf1](https://github.com/The-Vibe-Company/armada/commit/c332bf1bf4dd66080cfe36cf4bb1362a7a9357bc))
* **dashboard:** responsive mobile/tablet layout, drop 30s full-page refresh and dead route shims ([#4141](https://github.com/The-Vibe-Company/armada/issues/4141)) ([685b3c3](https://github.com/The-Vibe-Company/armada/commit/685b3c301ae51c6ebefe03d5d6899a1c61395846))
* **delegation:** scoped child message fails with child_outcome_unconfirmed (sandbox_not_ready) after async child launch ([#4163](https://github.com/The-Vibe-Company/armada/issues/4163)) ([#4179](https://github.com/The-Vibe-Company/armada/issues/4179)) ([5bd3196](https://github.com/The-Vibe-Company/armada/commit/5bd3196580adab13146e36a0552123a12830f769))
* **docker-host:** 'armada-docker-host upgrade' run from the installed binary reports success without upgrading ([#4122](https://github.com/The-Vibe-Company/armada/issues/4122)) ([8d42367](https://github.com/The-Vibe-Company/armada/commit/8d4236742062e02d6d2cd88181da7eec74925e19))
* **docker-host:** flag outdated daemon versions in the CLI and dashboard ([#4132](https://github.com/The-Vibe-Company/armada/issues/4132)) ([7976c40](https://github.com/The-Vibe-Company/armada/commit/7976c40283e538f2fe651c3718283fabb7837f09))
* **docker-host:** open review findings merged with the Docker Machine adapter ([#4111](https://github.com/The-Vibe-Company/armada/issues/4111)) must be fixed before the cutover ([#4135](https://github.com/The-Vibe-Company/armada/issues/4135)) ([6a12184](https://github.com/The-Vibe-Company/armada/commit/6a12184866be72cacaae6c9973229d2b4e005d2b))
* **docker-host:** prevent cleanup retry starvation at the poll exclusion limit ([#4131](https://github.com/The-Vibe-Company/armada/issues/4131)) ([49e3e36](https://github.com/The-Vibe-Company/armada/commit/49e3e3634b5e11fcda2b18e09385bdb4a049bc9a))
* **docker:** intermittent docker.launch.machine_start failure after harness_ready marks sandbox failed ([#4169](https://github.com/The-Vibe-Company/armada/issues/4169)) ([cd38e3b](https://github.com/The-Vibe-Company/armada/commit/cd38e3b165120b070feb2719927a7356bdd16369))
* **server:** a queued send wakes a stopped Modal runtime sandbox but the turn is never dispatched ([#4119](https://github.com/The-Vibe-Company/armada/issues/4119)) ([d23bc72](https://github.com/The-Vibe-Company/armada/commit/d23bc72248dcf9f6f663b369265028c40dabb221))
* **smoke:** investigate Docker real-model readiness timeout and stop conflict ([#4117](https://github.com/The-Vibe-Company/armada/issues/4117)) ([a067aea](https://github.com/The-Vibe-Company/armada/commit/a067aeabe4d524274bb831b37859f82688253824))
* **smoke:** investigate Docker real-model readiness timeout and stop conflict ([#4127](https://github.com/The-Vibe-Company/armada/issues/4127)) ([2b2fc17](https://github.com/The-Vibe-Company/armada/commit/2b2fc1756bbc3a842c100ea4c2601fad6a184427))
* **turns:** fence expired shared dispatch workers from successor receipts ([#4158](https://github.com/The-Vibe-Company/armada/issues/4158)) ([c34d16d](https://github.com/The-Vibe-Company/armada/commit/c34d16dc05de1274df2653402bbd56bba4075920))


### Performance Improvements

* **dashboard:** remove layout server round-trips, bound sidebar/list queries, and trim dead scripts ([#4153](https://github.com/The-Vibe-Company/armada/issues/4153)) ([95b1fe7](https://github.com/The-Vibe-Company/armada/commit/95b1fe7e99e4d4ed51a1310da334d322dda09336))
* **dashboard:** stream live sandbox chat updates over SSE instead of 2s polling ([#4160](https://github.com/The-Vibe-Company/armada/issues/4160)) ([7628d04](https://github.com/The-Vibe-Company/armada/commit/7628d046b073d56b93555679a4af96d5abf3dd54))


### Miscellaneous Chores

* **architecture:** native counter to zero; delete the drain script and the frozen-path rules ([#4112](https://github.com/The-Vibe-Company/armada/issues/4112)) ([fa68997](https://github.com/The-Vibe-Company/armada/commit/fa68997ac7cd06ecc7bf7dfee174b974ad240dc1))

## [12.0.0](https://github.com/The-Vibe-Company/armada/compare/v11.0.1...v12.0.0) (2026-11-24)


### ⚠ BREAKING CHANGES

* **core:** delete native launch admission ([#4106](https://github.com/The-Vibe-Company/armada/issues/4106))

### Bug Fixes

* **server:** stop serializing runtime callbacks on membership ([#4108](https://github.com/The-Vibe-Company/armada/issues/4108)) ([5cf973a](https://github.com/The-Vibe-Company/armada/commit/5cf973a664649ef3bb43e37cde0a14c4dde83fdf))


### Code Refactoring

* **core:** delete native launch admission ([#4106](https://github.com/The-Vibe-Company/armada/issues/4106)) ([c44f6ae](https://github.com/The-Vibe-Company/armada/commit/c44f6ae844e54966ed93c148889c6705d4c9b2bf))

## [11.0.1](https://github.com/The-Vibe-Company/armada/compare/v11.0.0...v11.0.1) (2026-11-24)


### Bug Fixes

* **cli:** send right after a Modal launch fails with conflict while the launch job is starting ([#4078](https://github.com/The-Vibe-Company/armada/issues/4078)) ([bc6abef](https://github.com/The-Vibe-Company/armada/commit/bc6abef2274a0e1973cd741010e01291e0a7ece9))
* **dashboard:** the Sandboxes list waits up to 10 s on per-sandbox status calls at every render ([#4088](https://github.com/The-Vibe-Company/armada/issues/4088)) ([8a90bd3](https://github.com/The-Vibe-Company/armada/commit/8a90bd3b610ff7fc9113309ee7e321c5bb027f68))
* **server:** send during an idle-pause stop returns conflict for minutes instead of queueing ([#4096](https://github.com/The-Vibe-Company/armada/issues/4096)) ([e6ace82](https://github.com/The-Vibe-Company/armada/commit/e6ace823cf0c27a3d8acd40d8e7c84d0188d7096))
* **snapshots:** Boat in-place snapshot rebuild fails at checkout_baseline with no failure reason ([#4086](https://github.com/The-Vibe-Company/armada/issues/4086)) ([1180cab](https://github.com/The-Vibe-Company/armada/commit/1180cabcd9366ad20311181e492fd7b473e63140))
* **snapshots:** Boat in-place snapshot rebuild fails at checkout_baseline with no failure reason ([#4090](https://github.com/The-Vibe-Company/armada/issues/4090)) ([8ee98bd](https://github.com/The-Vibe-Company/armada/commit/8ee98bda9688c005142a77801219d61773bb1145))

## [11.0.0](https://github.com/The-Vibe-Company/armada/compare/v10.0.1...v11.0.0) (2026-11-23)


### ⚠ BREAKING CHANGES

* **provider-boat:** delete native events, cursor and usage ([#4070](https://github.com/The-Vibe-Company/armada/issues/4070))
* **provider-boat:** delete native cwd and native Claude MCP ([#4036](https://github.com/The-Vibe-Company/armada/issues/4036))
* **cli:** admin commands become dashboard-only ([#4041](https://github.com/The-Vibe-Company/armada/issues/4041))

### Features

* **accounts:** choose and reserve in one admission transaction ([#4061](https://github.com/The-Vibe-Company/armada/issues/4061)) ([e41f43d](https://github.com/The-Vibe-Company/armada/commit/e41f43d48559a1920118bf3d477229be6c017a26))
* **docker:** no idle auto-stop on Docker hosts (keep stop after merge) ([#4067](https://github.com/The-Vibe-Company/armada/issues/4067)) ([b5cfbd2](https://github.com/The-Vibe-Company/armada/commit/b5cfbd2007c7b86956c02054e26db197f33c67e0))


### Bug Fixes

* **dashboard:** 'The agent stopped without saying what it did' shown above the agent's final message ([#4043](https://github.com/The-Vibe-Company/armada/issues/4043)) ([fd2d4de](https://github.com/The-Vibe-Company/armada/commit/fd2d4debb77730254c58b6855ac6590cdb0e68d6))
* **dashboard:** 'Waiting for you' counts stopped sandboxes (896 of 1617, overlapping Stopped 1590) ([#4063](https://github.com/The-Vibe-Company/armada/issues/4063)) ([c8793ac](https://github.com/The-Vibe-Company/armada/commit/c8793ac2842ff2a05f26d987f2ac12b18cf1fd80))
* **dashboard:** Working shows 0 and active runtime sandboxes read 'Waiting for you' ([#4073](https://github.com/The-Vibe-Company/armada/issues/4073)) ([a891aef](https://github.com/The-Vibe-Company/armada/commit/a891aef351a928457d3f68a0aea87e9d2f1689af))
* **jobs:** Modal launch initial turns run one at a time despite concurrency 4; 3-day-old queued jobs ([#4072](https://github.com/The-Vibe-Company/armada/issues/4072)) ([3b618da](https://github.com/The-Vibe-Company/armada/commit/3b618da285101c323d199ac1fbe7a1aa29dc5a35))
* **runtime:** Codex follow-up fails forever with invalid_encrypted_content on a long session ([#4059](https://github.com/The-Vibe-Company/armada/issues/4059)) ([0c67b17](https://github.com/The-Vibe-Company/armada/commit/0c67b17363f0cc5d412344ee59fa730cfb655879))
* **snapshots:** Boat in-place snapshot rebuild fails at checkout_baseline with no failure reason ([#4057](https://github.com/The-Vibe-Company/armada/issues/4057)) ([52f1cc0](https://github.com/The-Vibe-Company/armada/commit/52f1cc09ab7e18287640ead987e06fe5901f67ca))


### Code Refactoring

* **cli:** admin commands become dashboard-only ([#4041](https://github.com/The-Vibe-Company/armada/issues/4041)) ([ce11f63](https://github.com/The-Vibe-Company/armada/commit/ce11f636febbbc6e775cfc32a732d49ce998d7bd))
* **provider-boat:** delete native cwd and native Claude MCP ([#4036](https://github.com/The-Vibe-Company/armada/issues/4036)) ([f07410b](https://github.com/The-Vibe-Company/armada/commit/f07410bc537b87f49131d4e2824624b0988671ae))
* **provider-boat:** delete native events, cursor and usage ([#4070](https://github.com/The-Vibe-Company/armada/issues/4070)) ([15ed852](https://github.com/The-Vibe-Company/armada/commit/15ed8523f2a7db924b033ab2f134ad18c4d164a3))

## [10.0.1](https://github.com/The-Vibe-Company/armada/compare/v10.0.0...v10.0.1) (2026-11-23)


### Bug Fixes

* **runtime:** GitHub broker listen race leaves a dead credentials socket ([#4052](https://github.com/The-Vibe-Company/armada/issues/4052)) ([4e8fd27](https://github.com/The-Vibe-Company/armada/commit/4e8fd27161a5a66db662e7a0d4ee0cb1c26a06e3))
* **runtime:** GitHub broker sockets outside the Boat-remounted home ([#4058](https://github.com/The-Vibe-Company/armada/issues/4058)) ([9c5ae5c](https://github.com/The-Vibe-Company/armada/commit/9c5ae5c6be577e9da7cf9d8e09f67873ce8f9f79))

## [10.0.0](https://github.com/The-Vibe-Company/armada/compare/v9.0.1...v10.0.0) (2026-11-23)


### ⚠ BREAKING CHANGES

* **launch:** Modal launch runs as a job and answers `starting` ([#4017](https://github.com/The-Vibe-Company/armada/issues/4017))

### Features

* **launch:** Modal launch runs as a job and answers `starting` ([#4017](https://github.com/The-Vibe-Company/armada/issues/4017)) ([2e73baf](https://github.com/The-Vibe-Company/armada/commit/2e73baf67000f9fbc6b0f1a1e78ba3ec4a4b2bb9))


### Bug Fixes

* **boat:** runtime launch fails no_credentials refreshing a golden repository (9.0.0 regression) ([#4021](https://github.com/The-Vibe-Company/armada/issues/4021)) ([d39717a](https://github.com/The-Vibe-Company/armada/commit/d39717a51c8ded9eeeab2dea9111f605f594d621))
* **boat:** runtime launch fails no_credentials refreshing a golden repository (9.0.0 regression) ([#4025](https://github.com/The-Vibe-Company/armada/issues/4025)) ([af435bb](https://github.com/The-Vibe-Company/armada/commit/af435bb48c4d9b131e6788f6eba0ba123abe93b8))

## [9.0.1](https://github.com/The-Vibe-Company/armada/compare/v9.0.0...v9.0.1) (2026-11-22)


### Bug Fixes

* **boat:** runtime launch fails no_credentials refreshing a golden repository (9.0.0 regression) ([#4016](https://github.com/The-Vibe-Company/armada/issues/4016)) ([8fb1cc1](https://github.com/The-Vibe-Company/armada/commit/8fb1cc16720df310b86921ebb48e46b94b7399f3))

## [9.0.0](https://github.com/The-Vibe-Company/armada/compare/v8.0.0...v9.0.0) (2026-11-22)


### ⚠ BREAKING CHANGES

* **server:** Boat launches use the runtime by default ([#4012](https://github.com/The-Vibe-Company/armada/issues/4012))
* **server:** delete Modal native integration in the server ([#4009](https://github.com/The-Vibe-Company/armada/issues/4009))

### Features

* **launch:** Modal launch runs as a job and answers `starting` ([#4005](https://github.com/The-Vibe-Company/armada/issues/4005)) ([0b1d3fd](https://github.com/The-Vibe-Company/armada/commit/0b1d3fd05a47f9907ba06df1eb589a3ef5609e79))
* **server:** Boat launches use the runtime by default ([#3988](https://github.com/The-Vibe-Company/armada/issues/3988)) ([2e4de32](https://github.com/The-Vibe-Company/armada/commit/2e4de3275f27a22c0b3f1c2c3a8e6d02ec672fae))
* **server:** Boat launches use the runtime by default ([#3996](https://github.com/The-Vibe-Company/armada/issues/3996)) ([e43f94c](https://github.com/The-Vibe-Company/armada/commit/e43f94c4ebc7605138340dfe397447a539d9af24))
* **server:** Boat launches use the runtime by default ([#3998](https://github.com/The-Vibe-Company/armada/issues/3998)) ([64067a7](https://github.com/The-Vibe-Company/armada/commit/64067a7acbde3c27f73a906915fdb8653f721226))
* **server:** Boat launches use the runtime by default ([#4000](https://github.com/The-Vibe-Company/armada/issues/4000)) ([d4a12f0](https://github.com/The-Vibe-Company/armada/commit/d4a12f0c2d52fc958147587b9c74648449fe1839))
* **server:** Boat launches use the runtime by default ([#4004](https://github.com/The-Vibe-Company/armada/issues/4004)) ([96593de](https://github.com/The-Vibe-Company/armada/commit/96593deaa89064bd6163d59c20904e50bb070ac2))
* **server:** Boat launches use the runtime by default ([#4007](https://github.com/The-Vibe-Company/armada/issues/4007)) ([aed5e16](https://github.com/The-Vibe-Company/armada/commit/aed5e165e60281c67ea320f5adee10296b993b34))
* **server:** Boat launches use the runtime by default ([#4008](https://github.com/The-Vibe-Company/armada/issues/4008)) ([218b559](https://github.com/The-Vibe-Company/armada/commit/218b5594e477dc72231c7a0736959d212644cc0c))
* **server:** Boat launches use the runtime by default ([#4012](https://github.com/The-Vibe-Company/armada/issues/4012)) ([1992e75](https://github.com/The-Vibe-Company/armada/commit/1992e753e3a64081fd42cd7b5981e53394253457))


### Bug Fixes

* **boat:** owner stop stuck in stopping when snapshot verifiedAt precedes stoppedAt (regression after [#3904](https://github.com/The-Vibe-Company/armada/issues/3904)) ([#3994](https://github.com/The-Vibe-Company/armada/issues/3994)) ([926f37d](https://github.com/The-Vibe-Company/armada/commit/926f37d69f71bf2cf4e085dd8014926be4232660))
* **boat:** reading events right after a send returns 409 (VaultError, phase events) ([#3997](https://github.com/The-Vibe-Company/armada/issues/3997)) ([ae94686](https://github.com/The-Vibe-Company/armada/commit/ae9468678e6d55e105238a0335b6530eedc30cdf))
* **boat:** reading events right after a send returns 409 (VaultError, phase events) ([#3999](https://github.com/The-Vibe-Company/armada/issues/3999)) ([cade3b5](https://github.com/The-Vibe-Company/armada/commit/cade3b5d7370419a09ebd9f1cbeaa382bc1fa7e0))
* **boat:** reading events right after a send returns 409 (VaultError, phase events) ([#4001](https://github.com/The-Vibe-Company/armada/issues/4001)) ([82aade3](https://github.com/The-Vibe-Company/armada/commit/82aade30ee230bc869d773281c0b5e2e718fe2e7))
* **boat:** reading events right after a send returns 409 (VaultError, phase events) ([#4003](https://github.com/The-Vibe-Company/armada/issues/4003)) ([71cbd2d](https://github.com/The-Vibe-Company/armada/commit/71cbd2de4899d1f0794c5be41c0565dc23410cc0))
* **boat:** recorded status stays running for minutes after a native turn ends ([#4002](https://github.com/The-Vibe-Company/armada/issues/4002)) ([ff299eb](https://github.com/The-Vibe-Company/armada/commit/ff299ebcffa7db849569a10952fec3babf96eb6b))
* **server:** successful provider calls and normal events logged at error level ([#3995](https://github.com/The-Vibe-Company/armada/issues/3995)) ([307dd4f](https://github.com/The-Vibe-Company/armada/commit/307dd4f9faeaf2c374a2ab74bd4888b395cfb4d0))


### Code Refactoring

* **server:** delete Modal native integration in the server ([#4009](https://github.com/The-Vibe-Company/armada/issues/4009)) ([a920de6](https://github.com/The-Vibe-Company/armada/commit/a920de61c9caade2815f8b2db9dca60b15b9f9ef))

## [8.0.0](https://github.com/The-Vibe-Company/armada/compare/v7.0.0...v8.0.0) (2026-11-22)


### ⚠ BREAKING CHANGES

* **launch:** Modal launch runs as a job and answers `starting` ([#3933](https://github.com/The-Vibe-Company/armada/issues/3933))
* **core:** capability reads instead of provider-id branches in core ([#3930](https://github.com/The-Vibe-Company/armada/issues/3930))

### Features

* **agent-runtime:** extend command authority within the live epoch ([#3942](https://github.com/The-Vibe-Company/armada/issues/3942)) ([32e9e8b](https://github.com/The-Vibe-Company/armada/commit/32e9e8b07be39b6aacabb47ea2428274516eec61))
* **db:** support Antigravity model accounts ([#3730](https://github.com/The-Vibe-Company/armada/issues/3730)) ([b87e7ca](https://github.com/The-Vibe-Company/armada/commit/b87e7ca324ac53a1f4dedd18c9850548c5ef58be))
* **launch:** Modal launch runs as a job and answers `starting` ([#3929](https://github.com/The-Vibe-Company/armada/issues/3929)) ([f267a0e](https://github.com/The-Vibe-Company/armada/commit/f267a0ef7ab3f1345e45c9324d7f26d2a43a70b9))
* **launch:** Modal launch runs as a job and answers `starting` ([#3933](https://github.com/The-Vibe-Company/armada/issues/3933)) ([bf83f0c](https://github.com/The-Vibe-Company/armada/commit/bf83f0c711e9e297e3433d81ca835627923cc20d))
* **launch:** Modal launch runs as a job and answers `starting` ([#3935](https://github.com/The-Vibe-Company/armada/issues/3935)) ([26993b7](https://github.com/The-Vibe-Company/armada/commit/26993b704980611d34ed52dd392332284187e8a6))
* **launch:** Modal launch runs as a job and answers `starting` ([#3937](https://github.com/The-Vibe-Company/armada/issues/3937)) ([89bef1d](https://github.com/The-Vibe-Company/armada/commit/89bef1d286b6c2dab70fff2f79fc3a766a9119f6))
* **launch:** Modal launch runs as a job and answers `starting` ([#3939](https://github.com/The-Vibe-Company/armada/issues/3939)) ([1064efa](https://github.com/The-Vibe-Company/armada/commit/1064efaf4f64a409ad1a6625979b9813cd86d474))
* **launch:** Modal launch runs as a job and answers `starting` ([#3940](https://github.com/The-Vibe-Company/armada/issues/3940)) ([4e47669](https://github.com/The-Vibe-Company/armada/commit/4e476691480b16c9cd86ffaa1fd7b6192756e14f))
* **launch:** Modal launch runs as a job and answers `starting` ([#3941](https://github.com/The-Vibe-Company/armada/issues/3941)) ([efe090a](https://github.com/The-Vibe-Company/armada/commit/efe090a23525f2ef314ee617d700408aaa9f2663))
* **launch:** Modal launch runs as a job and answers `starting` ([#3943](https://github.com/The-Vibe-Company/armada/issues/3943)) ([3eb95ea](https://github.com/The-Vibe-Company/armada/commit/3eb95ea206ee242a10e4feafbfbfa08503d59059))
* **launch:** Modal launch runs as a job and answers `starting` ([#3945](https://github.com/The-Vibe-Company/armada/issues/3945)) ([33ad662](https://github.com/The-Vibe-Company/armada/commit/33ad662707d4d2b9e95070d3153470a6e22cecc7))
* **launch:** Modal launch runs as a job and answers `starting` ([#3948](https://github.com/The-Vibe-Company/armada/issues/3948)) ([0bdd23b](https://github.com/The-Vibe-Company/armada/commit/0bdd23b78e8ac73786c66d0a5ed74893a975803c))
* **launch:** Modal launch runs as a job and answers `starting` ([#3950](https://github.com/The-Vibe-Company/armada/issues/3950)) ([06ace95](https://github.com/The-Vibe-Company/armada/commit/06ace9574fd3bb44087c4efd6b834117fef90f01))
* **launch:** Modal launch runs as a job and answers `starting` ([#3953](https://github.com/The-Vibe-Company/armada/issues/3953)) ([97d1d9a](https://github.com/The-Vibe-Company/armada/commit/97d1d9a2aeaf6c862b23a8a47843fb6ad3d654cf))
* **launch:** Modal launch runs as a job and answers `starting` ([#3957](https://github.com/The-Vibe-Company/armada/issues/3957)) ([56fa1b4](https://github.com/The-Vibe-Company/armada/commit/56fa1b488ffb717c6f75a1680ba7265a419c87a2))
* **launch:** Modal launch runs as a job and answers `starting` ([#3961](https://github.com/The-Vibe-Company/armada/issues/3961)) ([859cf63](https://github.com/The-Vibe-Company/armada/commit/859cf63e09d4ad4f02a1e21abaf36b36e2b6b719))
* **launch:** Modal launch runs as a job and answers `starting` ([#3963](https://github.com/The-Vibe-Company/armada/issues/3963)) ([810fa67](https://github.com/The-Vibe-Company/armada/commit/810fa672b7d5de019f8a402cc24e10f00e1a0d75))
* **launch:** Modal launch runs as a job and answers `starting` ([#3965](https://github.com/The-Vibe-Company/armada/issues/3965)) ([fd612c3](https://github.com/The-Vibe-Company/armada/commit/fd612c309d58133cc6baeea04f09a626ffc7bb04))
* **launch:** Modal launch runs as a job and answers `starting` ([#3967](https://github.com/The-Vibe-Company/armada/issues/3967)) ([fa79cae](https://github.com/The-Vibe-Company/armada/commit/fa79cae22ac42f52b7b5ce08d69030c93c1edee3))
* **launch:** Modal launch runs as a job and answers `starting` ([#3970](https://github.com/The-Vibe-Company/armada/issues/3970)) ([acf252d](https://github.com/The-Vibe-Company/armada/commit/acf252d139bf9145b3b28bea983245800382cbad))
* **launch:** Modal launch runs as a job and answers `starting` ([#3972](https://github.com/The-Vibe-Company/armada/issues/3972)) ([358d1c7](https://github.com/The-Vibe-Company/armada/commit/358d1c7e5cf1b53f12ec9d3ac9e0ed8cd5ced240))
* **launch:** Modal launch runs as a job and answers `starting` ([#3973](https://github.com/The-Vibe-Company/armada/issues/3973)) ([7647d5a](https://github.com/The-Vibe-Company/armada/commit/7647d5a71784803ccd369ebd6ef19ff93edca9e0))
* **launch:** Modal launch runs as a job and answers `starting` ([#3975](https://github.com/The-Vibe-Company/armada/issues/3975)) ([7d5afd6](https://github.com/The-Vibe-Company/armada/commit/7d5afd6a50458494816459c0e6aeb39b677bb004))
* **launch:** Modal launch runs as a job and answers `starting` ([#3977](https://github.com/The-Vibe-Company/armada/issues/3977)) ([0dd2b8e](https://github.com/The-Vibe-Company/armada/commit/0dd2b8e82641aafb4cb9652e01ef300f6feff0bd))
* **launch:** Modal launch runs as a job and answers `starting` ([#3980](https://github.com/The-Vibe-Company/armada/issues/3980)) ([4e23ca4](https://github.com/The-Vibe-Company/armada/commit/4e23ca4db328837c7f263f0a619e7dfc00b6ca42))
* **server:** Boat launches use the runtime by default ([#3944](https://github.com/The-Vibe-Company/armada/issues/3944)) ([e5216be](https://github.com/The-Vibe-Company/armada/commit/e5216bed4885be692d4dfb8ec067ed768224ac2c))
* **server:** Boat launches use the runtime by default ([#3946](https://github.com/The-Vibe-Company/armada/issues/3946)) ([b439c79](https://github.com/The-Vibe-Company/armada/commit/b439c799a70311516b44f0b963bc586785762e9c))
* **server:** Boat launches use the runtime by default ([#3947](https://github.com/The-Vibe-Company/armada/issues/3947)) ([6f76c90](https://github.com/The-Vibe-Company/armada/commit/6f76c90a968876fa74e2f585119aaf2c8989cd0a))
* **server:** Boat launches use the runtime by default ([#3952](https://github.com/The-Vibe-Company/armada/issues/3952)) ([0fe5fb6](https://github.com/The-Vibe-Company/armada/commit/0fe5fb6d91ff20d31e4decde12cfa815c52a32be))
* **server:** Boat launches use the runtime by default ([#3955](https://github.com/The-Vibe-Company/armada/issues/3955)) ([9c8c644](https://github.com/The-Vibe-Company/armada/commit/9c8c644215ca416ecbc7d11b1ebfa4794ffb3433))
* **server:** Boat launches use the runtime by default ([#3958](https://github.com/The-Vibe-Company/armada/issues/3958)) ([64327a6](https://github.com/The-Vibe-Company/armada/commit/64327a60174c38d075dd16c1d4c0edab35a4c86d))
* **server:** Boat launches use the runtime by default ([#3960](https://github.com/The-Vibe-Company/armada/issues/3960)) ([6347ddd](https://github.com/The-Vibe-Company/armada/commit/6347ddd3e67863dcf7df76d118a7b0e838458cc4))
* **server:** Boat launches use the runtime by default ([#3962](https://github.com/The-Vibe-Company/armada/issues/3962)) ([b65fc14](https://github.com/The-Vibe-Company/armada/commit/b65fc14d272941967b10fc7e11d0514e19376b82))
* **server:** Boat launches use the runtime by default ([#3964](https://github.com/The-Vibe-Company/armada/issues/3964)) ([09f1780](https://github.com/The-Vibe-Company/armada/commit/09f1780cc3bdff6d7b5fc77ca3bcca2a9010c60d))
* **server:** Boat launches use the runtime by default ([#3966](https://github.com/The-Vibe-Company/armada/issues/3966)) ([572f3ef](https://github.com/The-Vibe-Company/armada/commit/572f3eff555c49d48c3f9025de9ff648abbb6711))
* **server:** Boat launches use the runtime by default ([#3968](https://github.com/The-Vibe-Company/armada/issues/3968)) ([0b9263b](https://github.com/The-Vibe-Company/armada/commit/0b9263bcd5ddc1043bb43f73f2adb6446db9378d))
* **server:** Boat launches use the runtime by default ([#3971](https://github.com/The-Vibe-Company/armada/issues/3971)) ([5f35994](https://github.com/The-Vibe-Company/armada/commit/5f359944d5e362b36e5f1f6d5ca6320f249330e2))
* **server:** Boat launches use the runtime by default ([#3974](https://github.com/The-Vibe-Company/armada/issues/3974)) ([ef8345f](https://github.com/The-Vibe-Company/armada/commit/ef8345fdc5f38d978986bafafc749871778c2d9b))
* **server:** Boat launches use the runtime by default ([#3976](https://github.com/The-Vibe-Company/armada/issues/3976)) ([dffb6f7](https://github.com/The-Vibe-Company/armada/commit/dffb6f714af8f7a7f59f96eba64ff1eddac7dec2))
* **server:** Boat launches use the runtime by default ([#3978](https://github.com/The-Vibe-Company/armada/issues/3978)) ([7fe012a](https://github.com/The-Vibe-Company/armada/commit/7fe012ac140f32c4ee404190d08cf6da1ab4cf36))
* **server:** Boat launches use the runtime by default ([#3981](https://github.com/The-Vibe-Company/armada/issues/3981)) ([16ee35f](https://github.com/The-Vibe-Company/armada/commit/16ee35f61d27931466e0d808bcdc2b75fcd611fe))
* **server:** Boat launches use the runtime by default ([#3984](https://github.com/The-Vibe-Company/armada/issues/3984)) ([be718a9](https://github.com/The-Vibe-Company/armada/commit/be718a9eee394273af1836cf21d4ac567b38da77))


### Bug Fixes

* **smoke:** derived step deadlines need max(3 x p99, 10 s), the 2 x p99 rule keeps failing releases ([#3921](https://github.com/The-Vibe-Company/armada/issues/3921)) ([e93d3f9](https://github.com/The-Vibe-Company/armada/commit/e93d3f9c72aa12f0a0571865a929718512a7417c))


### Code Refactoring

* **core:** capability reads instead of provider-id branches in core ([#3930](https://github.com/The-Vibe-Company/armada/issues/3930)) ([2981324](https://github.com/The-Vibe-Company/armada/commit/298132421e1e17796c299f139f3e49c8d2657711))

## [7.0.0](https://github.com/The-Vibe-Company/armada/compare/v6.0.0...v7.0.0) (2026-11-21)


### ⚠ BREAKING CHANGES

* **launch:** Modal launch runs as a job and answers `starting` ([#3905](https://github.com/The-Vibe-Company/armada/issues/3905))
* **launch:** Modal launch runs as a job and answers `starting` ([#3897](https://github.com/The-Vibe-Company/armada/issues/3897))
* **launch:** Modal launch runs as a job and answers `starting` ([#3893](https://github.com/The-Vibe-Company/armada/issues/3893))
* **launch:** Modal launch runs as a job and answers `starting` ([#3890](https://github.com/The-Vibe-Company/armada/issues/3890))
* **launch:** Modal launch runs as a job and answers `starting` ([#3888](https://github.com/The-Vibe-Company/armada/issues/3888))
* **launch:** Modal launch runs as a job and answers `starting` ([#3884](https://github.com/The-Vibe-Company/armada/issues/3884))

### Features

* **launch:** Modal launch runs as a job and answers `starting` ([#3884](https://github.com/The-Vibe-Company/armada/issues/3884)) ([81ae560](https://github.com/The-Vibe-Company/armada/commit/81ae560eb61ba182747eb9f4734fca2ed7ac2450))
* **launch:** Modal launch runs as a job and answers `starting` ([#3888](https://github.com/The-Vibe-Company/armada/issues/3888)) ([e6aee45](https://github.com/The-Vibe-Company/armada/commit/e6aee4532ab291c2409199a4f7e33da614e43c69))
* **launch:** Modal launch runs as a job and answers `starting` ([#3890](https://github.com/The-Vibe-Company/armada/issues/3890)) ([cce2cee](https://github.com/The-Vibe-Company/armada/commit/cce2cee1e749bda999c980640f277cfb000f1383))
* **launch:** Modal launch runs as a job and answers `starting` ([#3893](https://github.com/The-Vibe-Company/armada/issues/3893)) ([823e097](https://github.com/The-Vibe-Company/armada/commit/823e09702101ac15bb1b45c5bb754cbbef4ddf15))
* **launch:** Modal launch runs as a job and answers `starting` ([#3897](https://github.com/The-Vibe-Company/armada/issues/3897)) ([1bd67cf](https://github.com/The-Vibe-Company/armada/commit/1bd67cf5ee79cd9534d96c412f4433262fbc82e4))
* **launch:** Modal launch runs as a job and answers `starting` ([#3905](https://github.com/The-Vibe-Company/armada/issues/3905)) ([08446d1](https://github.com/The-Vibe-Company/armada/commit/08446d1b0fc56cf7f86f97ecd23f1119be6c531c))


### Bug Fixes

* **boat:** owner stop stuck in stopping because the snapshot is verified before the stop time ([#3904](https://github.com/The-Vibe-Company/armada/issues/3904)) ([8896d2c](https://github.com/The-Vibe-Company/armada/commit/8896d2c3ea34d48b1a47172ccf82d04734fc8ff0))
* **cli:** armada whoami fails with Unknown flag --org on a saved login ([#3902](https://github.com/The-Vibe-Company/armada/issues/3902)) ([e0faadf](https://github.com/The-Vibe-Company/armada/commit/e0faadfaa6ac0ec4b4dfe94c2175332518ed8697))
* **server:** http_request logs every request at error level ([#3903](https://github.com/The-Vibe-Company/armada/issues/3903)) ([73c38ce](https://github.com/The-Vibe-Company/armada/commit/73c38ced240e785cfaa9bfe957a5dcffab1e4ce6))

## [6.0.0](https://github.com/The-Vibe-Company/armada/compare/v5.0.0...v6.0.0) (2026-11-21)


### ⚠ BREAKING CHANGES

* **launch:** Modal launch runs as a job and answers `starting` ([#3872](https://github.com/The-Vibe-Company/armada/issues/3872))
* **launch:** Modal launch runs as a job and answers `starting` ([#3869](https://github.com/The-Vibe-Company/armada/issues/3869))
* **launch:** Modal launch runs as a job and answers `starting` ([#3865](https://github.com/The-Vibe-Company/armada/issues/3865))
* **launch:** Modal launch runs as a job and answers `starting` ([#3860](https://github.com/The-Vibe-Company/armada/issues/3860))
* **launch:** Modal launch runs as a job and answers `starting` ([#3854](https://github.com/The-Vibe-Company/armada/issues/3854))
* **launch:** Modal launch runs as a job and answers `starting` ([#3850](https://github.com/The-Vibe-Company/armada/issues/3850))
* **launch:** Modal launch runs as a job and answers `starting` ([#3844](https://github.com/The-Vibe-Company/armada/issues/3844))
* **launch:** Modal launch runs as a job and answers `starting` ([#3837](https://github.com/The-Vibe-Company/armada/issues/3837))
* **launch:** Modal launch runs as a job and answers `starting` ([#3831](https://github.com/The-Vibe-Company/armada/issues/3831))
* **launch:** Modal launch runs as a job and answers `starting` ([#3827](https://github.com/The-Vibe-Company/armada/issues/3827))
* **launch:** Modal launch runs as a job and answers `starting` ([#3821](https://github.com/The-Vibe-Company/armada/issues/3821))
* **launch:** Modal launch runs as a job and answers `starting` ([#3814](https://github.com/The-Vibe-Company/armada/issues/3814))
* **launch:** Modal launch runs as a job and answers `starting` ([#3807](https://github.com/The-Vibe-Company/armada/issues/3807))
* **launch:** Modal launch runs as a job and answers `starting` ([#3804](https://github.com/The-Vibe-Company/armada/issues/3804))
* **launch:** Modal launch runs as a job and answers `starting` ([#3801](https://github.com/The-Vibe-Company/armada/issues/3801))
* **launch:** Modal launch runs as a job and answers `starting` ([#3797](https://github.com/The-Vibe-Company/armada/issues/3797))
* **launch:** Modal launch runs as a job and answers `starting` ([#3793](https://github.com/The-Vibe-Company/armada/issues/3793))
* **launch:** Modal launch runs as a job and answers `starting` ([#3791](https://github.com/The-Vibe-Company/armada/issues/3791))
* **launch:** Modal launch runs as a job and answers `starting` ([#3789](https://github.com/The-Vibe-Company/armada/issues/3789))
* **launch:** Modal launch runs as a job and answers `starting` ([#3785](https://github.com/The-Vibe-Company/armada/issues/3785))
* **launch:** Modal launch runs as a job and answers `starting` ([#3781](https://github.com/The-Vibe-Company/armada/issues/3781))
* **launch:** Modal launch runs as a job and answers `starting` ([#3778](https://github.com/The-Vibe-Company/armada/issues/3778))
* **launch:** Modal launch runs as a job and answers `starting` ([#3774](https://github.com/The-Vibe-Company/armada/issues/3774))
* **cli:** new, prompt, info, ls, stop and rm ([#3772](https://github.com/The-Vibe-Company/armada/issues/3772))
* **cli:** admin commands become dashboard-only ([#3767](https://github.com/The-Vibe-Company/armada/issues/3767))
* **launch:** Modal launch runs as a job and answers `starting` ([#3768](https://github.com/The-Vibe-Company/armada/issues/3768))
* **cli:** admin commands become dashboard-only ([#3765](https://github.com/The-Vibe-Company/armada/issues/3765))
* **launch:** Modal launch runs as a job and answers `starting` ([#3763](https://github.com/The-Vibe-Company/armada/issues/3763))
* **cli:** admin commands become dashboard-only ([#3762](https://github.com/The-Vibe-Company/armada/issues/3762))
* **cli:** new, prompt, info, ls, stop and rm ([#3757](https://github.com/The-Vibe-Company/armada/issues/3757))
* **launch:** Modal launch runs as a job and answers `starting` ([#3761](https://github.com/The-Vibe-Company/armada/issues/3761))
* **cli:** admin commands become dashboard-only ([#3759](https://github.com/The-Vibe-Company/armada/issues/3759))
* **launch:** Modal launch runs as a job and answers `starting` ([#3754](https://github.com/The-Vibe-Company/armada/issues/3754))
* **launch:** Modal launch runs as a job and answers `starting` ([#3745](https://github.com/The-Vibe-Company/armada/issues/3745))
* **server:** Modal launches use the runtime by default ([#3746](https://github.com/The-Vibe-Company/armada/issues/3746))
* **launch:** Modal launch runs as a job and answers `starting` ([#3742](https://github.com/The-Vibe-Company/armada/issues/3742))
* **launch:** Modal launch runs as a job and answers `starting` ([#3740](https://github.com/The-Vibe-Company/armada/issues/3740))
* **server:** Boat launches use the runtime by default ([#3738](https://github.com/The-Vibe-Company/armada/issues/3738))
* **server:** Modal launches use the runtime by default ([#3737](https://github.com/The-Vibe-Company/armada/issues/3737))
* **launch:** Modal launch runs as a job and answers `starting` ([#3734](https://github.com/The-Vibe-Company/armada/issues/3734))
* **cli:** account and host families ([#3731](https://github.com/The-Vibe-Company/armada/issues/3731))
* **launch:** Modal launch runs as a job and answers `starting` ([#3729](https://github.com/The-Vibe-Company/armada/issues/3729))
* **cli:** new, prompt, info, ls, stop and rm ([#3726](https://github.com/The-Vibe-Company/armada/issues/3726))
* **cli:** account and host families ([#3725](https://github.com/The-Vibe-Company/armada/issues/3725))
* **launch:** Modal launch runs as a job and answers `starting` ([#3724](https://github.com/The-Vibe-Company/armada/issues/3724))
* **cli:** new, prompt, info, ls, stop and rm ([#3722](https://github.com/The-Vibe-Company/armada/issues/3722))
* **cli:** account and host families ([#3721](https://github.com/The-Vibe-Company/armada/issues/3721))
* **cli:** new, prompt, info, ls, stop and rm ([#3717](https://github.com/The-Vibe-Company/armada/issues/3717))
* **launch:** Modal launch runs as a job and answers `starting` ([#3714](https://github.com/The-Vibe-Company/armada/issues/3714))
* **cli:** account and host families ([#3711](https://github.com/The-Vibe-Company/armada/issues/3711))
* **cli:** new, prompt, info, ls, stop and rm ([#3700](https://github.com/The-Vibe-Company/armada/issues/3700))
* **cli:** snapshot family in six verbs ([#3708](https://github.com/The-Vibe-Company/armada/issues/3708))
* **launch:** Modal launch runs as a job and answers `starting` ([#3709](https://github.com/The-Vibe-Company/armada/issues/3709))
* **cli:** account and host families ([#3703](https://github.com/The-Vibe-Company/armada/issues/3703))
* **cli:** events, exec and outputs ([#3706](https://github.com/The-Vibe-Company/armada/issues/3706))

### Features

* **accounts:** one-step Antigravity Google sign-in from the CLI ([#3758](https://github.com/The-Vibe-Company/armada/issues/3758)) ([546fc46](https://github.com/The-Vibe-Company/armada/commit/546fc46c633dcda1447213939ba0dabd94d31e7b))
* **cli:** account and host families ([#3703](https://github.com/The-Vibe-Company/armada/issues/3703)) ([09d043c](https://github.com/The-Vibe-Company/armada/commit/09d043c5ede4aee010786a6e18934c8649261fb3))
* **cli:** account and host families ([#3711](https://github.com/The-Vibe-Company/armada/issues/3711)) ([178bafa](https://github.com/The-Vibe-Company/armada/commit/178bafa69ba97cea76f31fa0b3d485c789a81188))
* **cli:** account and host families ([#3721](https://github.com/The-Vibe-Company/armada/issues/3721)) ([8f7894e](https://github.com/The-Vibe-Company/armada/commit/8f7894e8d73cbc3133d35bff73ce7ebe9d553b48))
* **cli:** account and host families ([#3725](https://github.com/The-Vibe-Company/armada/issues/3725)) ([7291ef6](https://github.com/The-Vibe-Company/armada/commit/7291ef663e56e469f3c0ff3d6f874abcdd71d2f5))
* **cli:** account and host families ([#3731](https://github.com/The-Vibe-Company/armada/issues/3731)) ([a08bd99](https://github.com/The-Vibe-Company/armada/commit/a08bd99d6c60e927b849df7c7bcbf3e682166b92))
* **cli:** events, exec and outputs ([#3706](https://github.com/The-Vibe-Company/armada/issues/3706)) ([a0eeef2](https://github.com/The-Vibe-Company/armada/commit/a0eeef26bab35f75dd30ef732c36ba2fab005a9f))
* **cli:** new, prompt, info, ls, stop and rm ([#3700](https://github.com/The-Vibe-Company/armada/issues/3700)) ([8de105d](https://github.com/The-Vibe-Company/armada/commit/8de105d56b8dc35bfa4d0c552a048181f06166b9))
* **cli:** new, prompt, info, ls, stop and rm ([#3717](https://github.com/The-Vibe-Company/armada/issues/3717)) ([1c74ba7](https://github.com/The-Vibe-Company/armada/commit/1c74ba717a8aed62f924f1563c755114090f8923))
* **cli:** new, prompt, info, ls, stop and rm ([#3722](https://github.com/The-Vibe-Company/armada/issues/3722)) ([c52affd](https://github.com/The-Vibe-Company/armada/commit/c52affd0973287e39482e4d0391c9e855044b80b))
* **cli:** new, prompt, info, ls, stop and rm ([#3726](https://github.com/The-Vibe-Company/armada/issues/3726)) ([80ea796](https://github.com/The-Vibe-Company/armada/commit/80ea7963aef15b5a05f24040b3438c3457e292c6))
* **cli:** new, prompt, info, ls, stop and rm ([#3757](https://github.com/The-Vibe-Company/armada/issues/3757)) ([1aaf4ba](https://github.com/The-Vibe-Company/armada/commit/1aaf4ba9ec41987fef8637deaf1c139276794d5a))
* **cli:** new, prompt, info, ls, stop and rm ([#3772](https://github.com/The-Vibe-Company/armada/issues/3772)) ([b3f1924](https://github.com/The-Vibe-Company/armada/commit/b3f19248c5757650cde6b8992f2c0de929f52d58))
* **cli:** snapshot family in six verbs ([#3708](https://github.com/The-Vibe-Company/armada/issues/3708)) ([7fb1670](https://github.com/The-Vibe-Company/armada/commit/7fb1670657afa2d3abbe88c83784685afd2119af))
* **harness:** Antigravity as a fourth harness ([#3683](https://github.com/The-Vibe-Company/armada/issues/3683)) ([6a91406](https://github.com/The-Vibe-Company/armada/commit/6a914064deff8c1e458829d6ec266ec6dee4e361))
* **harness:** antigravity harness and account kind in the database, core catalog and CLI ([#3718](https://github.com/The-Vibe-Company/armada/issues/3718)) ([de53e53](https://github.com/The-Vibe-Company/armada/commit/de53e538fcbcfda6d1f2a69c0a31c279e4e54c01))
* **harness:** antigravity harness and account kind in the database, core catalog and CLI ([#3723](https://github.com/The-Vibe-Company/armada/issues/3723)) ([df75f5d](https://github.com/The-Vibe-Company/armada/commit/df75f5d995c7408371e14d0938e219326b2644c2))
* **harness:** launch Antigravity on Modal and Docker with an antigravity model account ([#3688](https://github.com/The-Vibe-Company/armada/issues/3688)) ([d13506e](https://github.com/The-Vibe-Company/armada/commit/d13506e6b91c95da3a1c926688c642be7a15ebb3))
* **harness:** launch Antigravity on Modal and Docker with an antigravity model account ([#3693](https://github.com/The-Vibe-Company/armada/issues/3693)) ([79b0a72](https://github.com/The-Vibe-Company/armada/commit/79b0a72fc494302877aaaf6c807648a06c6c76c1))
* **harness:** launch Antigravity on Modal and Docker with an antigravity model account ([#3698](https://github.com/The-Vibe-Company/armada/issues/3698)) ([fa06a3d](https://github.com/The-Vibe-Company/armada/commit/fa06a3d513756f906d9ba9c11cf7a5ea8c16c3ad))
* **launch:** Modal launch runs as a job and answers `starting` ([#3709](https://github.com/The-Vibe-Company/armada/issues/3709)) ([b5684fb](https://github.com/The-Vibe-Company/armada/commit/b5684fbe82a91fb6b5c30082de02ca563b3fabbb))
* **launch:** Modal launch runs as a job and answers `starting` ([#3714](https://github.com/The-Vibe-Company/armada/issues/3714)) ([cf8768b](https://github.com/The-Vibe-Company/armada/commit/cf8768ba2e29c3a7dee88826428cc808232325cd))
* **launch:** Modal launch runs as a job and answers `starting` ([#3724](https://github.com/The-Vibe-Company/armada/issues/3724)) ([a397da8](https://github.com/The-Vibe-Company/armada/commit/a397da834454b969f60bccf9c94f31649e65ea98))
* **launch:** Modal launch runs as a job and answers `starting` ([#3729](https://github.com/The-Vibe-Company/armada/issues/3729)) ([326cfbe](https://github.com/The-Vibe-Company/armada/commit/326cfbe8b5f8da9d6d3301467105421439f5f746))
* **launch:** Modal launch runs as a job and answers `starting` ([#3734](https://github.com/The-Vibe-Company/armada/issues/3734)) ([7129618](https://github.com/The-Vibe-Company/armada/commit/712961855230d73d9a56d7f7bf36ed7565674e1a))
* **launch:** Modal launch runs as a job and answers `starting` ([#3740](https://github.com/The-Vibe-Company/armada/issues/3740)) ([c58c29a](https://github.com/The-Vibe-Company/armada/commit/c58c29ab7a091778b446ffaa817164055a4053f8))
* **launch:** Modal launch runs as a job and answers `starting` ([#3742](https://github.com/The-Vibe-Company/armada/issues/3742)) ([5392ee7](https://github.com/The-Vibe-Company/armada/commit/5392ee77d260457aa8598cbb97e50bc23f9db8f2))
* **launch:** Modal launch runs as a job and answers `starting` ([#3745](https://github.com/The-Vibe-Company/armada/issues/3745)) ([71ec91b](https://github.com/The-Vibe-Company/armada/commit/71ec91b1bd76a219161cdaede9419029d59334ff))
* **launch:** Modal launch runs as a job and answers `starting` ([#3754](https://github.com/The-Vibe-Company/armada/issues/3754)) ([89e1479](https://github.com/The-Vibe-Company/armada/commit/89e1479a61fc23b246a4659e686bca1643d2abf1))
* **launch:** Modal launch runs as a job and answers `starting` ([#3761](https://github.com/The-Vibe-Company/armada/issues/3761)) ([3669bfa](https://github.com/The-Vibe-Company/armada/commit/3669bfa00f85935d9ec3bbdf623f641313a8bb36))
* **launch:** Modal launch runs as a job and answers `starting` ([#3763](https://github.com/The-Vibe-Company/armada/issues/3763)) ([35c5416](https://github.com/The-Vibe-Company/armada/commit/35c5416a091520933a1d36a6c7a8c2492459d811))
* **launch:** Modal launch runs as a job and answers `starting` ([#3768](https://github.com/The-Vibe-Company/armada/issues/3768)) ([f11a4b0](https://github.com/The-Vibe-Company/armada/commit/f11a4b02470c08b13ce9e23f3d559ec0269f9702))
* **launch:** Modal launch runs as a job and answers `starting` ([#3774](https://github.com/The-Vibe-Company/armada/issues/3774)) ([cd893d6](https://github.com/The-Vibe-Company/armada/commit/cd893d6952f4bf5731f895b1616c54719efa92e7))
* **launch:** Modal launch runs as a job and answers `starting` ([#3778](https://github.com/The-Vibe-Company/armada/issues/3778)) ([0fb90f3](https://github.com/The-Vibe-Company/armada/commit/0fb90f33c5cab1157c024c74ed9a152d1a1b159f))
* **launch:** Modal launch runs as a job and answers `starting` ([#3781](https://github.com/The-Vibe-Company/armada/issues/3781)) ([0d4be55](https://github.com/The-Vibe-Company/armada/commit/0d4be55151bc4002bd75852b59ce51e6fd096e38))
* **launch:** Modal launch runs as a job and answers `starting` ([#3785](https://github.com/The-Vibe-Company/armada/issues/3785)) ([d2811cf](https://github.com/The-Vibe-Company/armada/commit/d2811cf384c0d78e3614a51f0c6d1eea2134da4c))
* **launch:** Modal launch runs as a job and answers `starting` ([#3789](https://github.com/The-Vibe-Company/armada/issues/3789)) ([76c00b2](https://github.com/The-Vibe-Company/armada/commit/76c00b24ac4b8402afb7f68f46584182251e186e))
* **launch:** Modal launch runs as a job and answers `starting` ([#3791](https://github.com/The-Vibe-Company/armada/issues/3791)) ([c6cc6c8](https://github.com/The-Vibe-Company/armada/commit/c6cc6c87597c8935887993bbc992cf36ca813cba))
* **launch:** Modal launch runs as a job and answers `starting` ([#3793](https://github.com/The-Vibe-Company/armada/issues/3793)) ([78a407f](https://github.com/The-Vibe-Company/armada/commit/78a407f37aad45eda7b5d221eec1db2d3bec667e))
* **launch:** Modal launch runs as a job and answers `starting` ([#3797](https://github.com/The-Vibe-Company/armada/issues/3797)) ([ce01f3f](https://github.com/The-Vibe-Company/armada/commit/ce01f3f262198993064841ccb48cd52909bd8e9d))
* **launch:** Modal launch runs as a job and answers `starting` ([#3801](https://github.com/The-Vibe-Company/armada/issues/3801)) ([b1b0d21](https://github.com/The-Vibe-Company/armada/commit/b1b0d2171eb8b674d771f021297276744ecf2856))
* **launch:** Modal launch runs as a job and answers `starting` ([#3804](https://github.com/The-Vibe-Company/armada/issues/3804)) ([b1863dc](https://github.com/The-Vibe-Company/armada/commit/b1863dc25b5c8302a51c5a5b9e3561b5b6d593c9))
* **launch:** Modal launch runs as a job and answers `starting` ([#3807](https://github.com/The-Vibe-Company/armada/issues/3807)) ([3d45ea8](https://github.com/The-Vibe-Company/armada/commit/3d45ea845080a7f1001797d02a535086192cac73))
* **launch:** Modal launch runs as a job and answers `starting` ([#3814](https://github.com/The-Vibe-Company/armada/issues/3814)) ([614c469](https://github.com/The-Vibe-Company/armada/commit/614c4694550d4592882e70a2588333377846ec71))
* **launch:** Modal launch runs as a job and answers `starting` ([#3821](https://github.com/The-Vibe-Company/armada/issues/3821)) ([a773f62](https://github.com/The-Vibe-Company/armada/commit/a773f6210ec1f8c68556a5b9aa603f7bd31bb4c8))
* **launch:** Modal launch runs as a job and answers `starting` ([#3827](https://github.com/The-Vibe-Company/armada/issues/3827)) ([fa8e67b](https://github.com/The-Vibe-Company/armada/commit/fa8e67bd1463612df8baa6ded438f0bb1c73a0a2))
* **launch:** Modal launch runs as a job and answers `starting` ([#3831](https://github.com/The-Vibe-Company/armada/issues/3831)) ([41c860e](https://github.com/The-Vibe-Company/armada/commit/41c860e80911029966540ac79eafb5fb355b8333))
* **launch:** Modal launch runs as a job and answers `starting` ([#3837](https://github.com/The-Vibe-Company/armada/issues/3837)) ([ee5ce4e](https://github.com/The-Vibe-Company/armada/commit/ee5ce4ea210e5783a4065d1393cc9886dd80511d))
* **launch:** Modal launch runs as a job and answers `starting` ([#3844](https://github.com/The-Vibe-Company/armada/issues/3844)) ([8d26955](https://github.com/The-Vibe-Company/armada/commit/8d26955f04bf9aa66ed4c409858055a9b0c3cd90))
* **launch:** Modal launch runs as a job and answers `starting` ([#3850](https://github.com/The-Vibe-Company/armada/issues/3850)) ([3c93af4](https://github.com/The-Vibe-Company/armada/commit/3c93af4d70ff0b0c501deecb02f426af3e9cf48e))
* **launch:** Modal launch runs as a job and answers `starting` ([#3854](https://github.com/The-Vibe-Company/armada/issues/3854)) ([d270174](https://github.com/The-Vibe-Company/armada/commit/d270174a9792bb98f0700d6b000b93a7b9c60212))
* **launch:** Modal launch runs as a job and answers `starting` ([#3860](https://github.com/The-Vibe-Company/armada/issues/3860)) ([d79ee51](https://github.com/The-Vibe-Company/armada/commit/d79ee51c6765fe198509a48d18fe6b9938d3ee59))
* **launch:** Modal launch runs as a job and answers `starting` ([#3865](https://github.com/The-Vibe-Company/armada/issues/3865)) ([9ec20dd](https://github.com/The-Vibe-Company/armada/commit/9ec20ddbefcd3fef2c05936963c45c328da999a3))
* **launch:** Modal launch runs as a job and answers `starting` ([#3869](https://github.com/The-Vibe-Company/armada/issues/3869)) ([34ba9e0](https://github.com/The-Vibe-Company/armada/commit/34ba9e0e461f3fb075273d40c10d47b0bb84c190))
* **launch:** Modal launch runs as a job and answers `starting` ([#3872](https://github.com/The-Vibe-Company/armada/issues/3872)) ([28cc9a7](https://github.com/The-Vibe-Company/armada/commit/28cc9a77eab50679c06736dd88c4be66afa029fe))
* **runtime:** Antigravity driver on the shared ACP v1 driver ([#3681](https://github.com/The-Vibe-Company/armada/issues/3681)) ([eb01ac4](https://github.com/The-Vibe-Company/armada/commit/eb01ac44f7c7b616e6a4c75405c727f80ff32a39))
* **runtime:** pinned Antigravity CLI artifact and ACP spike record ([#3680](https://github.com/The-Vibe-Company/armada/issues/3680)) ([72272ff](https://github.com/The-Vibe-Company/armada/commit/72272ffbae37dfa435945f89f9fe54eadba98a5b))
* **sdk:** event stream in the SDK; armada events -f uses it ([#3719](https://github.com/The-Vibe-Company/armada/issues/3719)) ([c217ccd](https://github.com/The-Vibe-Company/armada/commit/c217ccd3c843482a2aec19864fe3272e140e43d9))
* **server:** Boat launches use the runtime by default ([#3738](https://github.com/The-Vibe-Company/armada/issues/3738)) ([8d82a67](https://github.com/The-Vibe-Company/armada/commit/8d82a670bb19355d2b8f4f91a9f4dddd66ac4e07))
* **server:** Modal launches use the runtime by default ([#3737](https://github.com/The-Vibe-Company/armada/issues/3737)) ([15aef7d](https://github.com/The-Vibe-Company/armada/commit/15aef7d47d614f45dce2beb8186853389a30127d))
* **server:** Modal launches use the runtime by default ([#3746](https://github.com/The-Vibe-Company/armada/issues/3746)) ([66cf96d](https://github.com/The-Vibe-Company/armada/commit/66cf96d6e784ca55444eb981f30572a103fd7c77))


### Bug Fixes

* **accounts:** settle expired turns with obsolete runtime evidence ([#3728](https://github.com/The-Vibe-Company/armada/issues/3728)) ([b589a52](https://github.com/The-Vibe-Company/armada/commit/b589a52342ca425475c65ca9c3ebf0818580b5a2))
* **boat:** Boat stops never complete; the retained snapshot is read as pending forever ([#3751](https://github.com/The-Vibe-Company/armada/issues/3751)) ([55c56ed](https://github.com/The-Vibe-Company/armada/commit/55c56ed3751fb7012caa5fcbd38c7ac561636351))
* **boat:** reading logs right after a send returns a 502 provider_unavailable ([#3770](https://github.com/The-Vibe-Company/armada/issues/3770)) ([c846007](https://github.com/The-Vibe-Company/armada/commit/c8460077b380d31c5ff57bef773d9864c682fcef))
* **boat:** reading logs right after a send returns a 502 provider_unavailable ([#3776](https://github.com/The-Vibe-Company/armada/issues/3776)) ([ae27517](https://github.com/The-Vibe-Company/armada/commit/ae2751735cae64dc8c2bb587de273104b9b2734d))
* **boat:** reading logs right after a send returns a 502 provider_unavailable ([#3779](https://github.com/The-Vibe-Company/armada/issues/3779)) ([ae7c8ab](https://github.com/The-Vibe-Company/armada/commit/ae7c8abdd0906035d94bfd618ba555c185237d31))
* **boat:** reading logs right after a send returns a 502 provider_unavailable ([#3782](https://github.com/The-Vibe-Company/armada/issues/3782)) ([b5efba1](https://github.com/The-Vibe-Company/armada/commit/b5efba109f1f26bd7502656b0ed970b58e166773))
* **lifecycle:** stop returns conflict on staging during resume or launch (stop_resumed, scoped_parent_cleanup) ([#3832](https://github.com/The-Vibe-Company/armada/issues/3832)) ([e39bd17](https://github.com/The-Vibe-Company/armada/commit/e39bd17230d50a7507b3dcbae331151387312a22))
* **lifecycle:** stop returns conflict on staging during resume or launch (stop_resumed, scoped_parent_cleanup) ([#3857](https://github.com/The-Vibe-Company/armada/issues/3857)) ([bf3aeb0](https://github.com/The-Vibe-Company/armada/commit/bf3aeb06e90394b697ea5f767c750c3b3ebdc03c))
* **provider-modal:** recover observed launch allocations ([#3691](https://github.com/The-Vibe-Company/armada/issues/3691)) ([0785c05](https://github.com/The-Vibe-Company/armada/commit/0785c05c29e33b0a4a17273691858dc39717f4eb))
* **runtime:** download the pinned Antigravity CLI from Google instead of redistributing it ([#3733](https://github.com/The-Vibe-Company/armada/issues/3733)) ([5b65da8](https://github.com/The-Vibe-Company/armada/commit/5b65da8e02ab92030a24adbcc909950a5c2fc250))
* **runtime:** GitHub git/gh wrappers require /usr/bin/python3, so runtime launches fail on goldens without python3 ([#3799](https://github.com/The-Vibe-Company/armada/issues/3799)) ([760ed3b](https://github.com/The-Vibe-Company/armada/commit/760ed3b5640ff7b2897b13408ebe90429bf1cffd))
* **smoke:** release smoke red on scoped_child_stop (scoped_stop_unproven) and lifecycle resume_usage ([#3677](https://github.com/The-Vibe-Company/armada/issues/3677)) ([8b195ca](https://github.com/The-Vibe-Company/armada/commit/8b195caceb8e422fa36f20a8d30a2a4de0be3f7d))
* **smoke:** release smoke red on scoped_child_stop (scoped_stop_unproven) and lifecycle resume_usage ([#3689](https://github.com/The-Vibe-Company/armada/issues/3689)) ([18e2abc](https://github.com/The-Vibe-Company/armada/commit/18e2abcda32e8ce4be66627322539e82c72b200e))
* **smoke:** release smoke red on scoped_child_stop (scoped_stop_unproven) and lifecycle resume_usage ([#3798](https://github.com/The-Vibe-Company/armada/issues/3798)) ([cae5abc](https://github.com/The-Vibe-Company/armada/commit/cae5abcafa7a7d233ef3c80e69aeb782d05b2385))
* **smoke:** release smoke red on scoped_child_stop (scoped_stop_unproven) and lifecycle resume_usage ([#3805](https://github.com/The-Vibe-Company/armada/issues/3805)) ([0aefc40](https://github.com/The-Vibe-Company/armada/commit/0aefc400186a3ce8ae4bfb63b25ca38b018718f6))
* **smoke:** release smoke red on scoped_child_stop (scoped_stop_unproven) and lifecycle resume_usage ([#3834](https://github.com/The-Vibe-Company/armada/issues/3834)) ([81bb086](https://github.com/The-Vibe-Company/armada/commit/81bb0863219988fa7dc879827d43fc8e3404ba8f))
* **smoke:** release smoke red on scoped_child_stop (scoped_stop_unproven) and lifecycle resume_usage ([#3849](https://github.com/The-Vibe-Company/armada/issues/3849)) ([46310c4](https://github.com/The-Vibe-Company/armada/commit/46310c42ebc9aa519169ebc733d7e934cf582ede))
* **staging:** templates lane template_model_account fails with request_failed ([#3861](https://github.com/The-Vibe-Company/armada/issues/3861)) ([ebf7590](https://github.com/The-Vibe-Company/armada/commit/ebf7590d69d5cb4f3bd52c1c5cae46f91c21a825))
* **staging:** templates lane template_model_account fails with request_failed ([#3867](https://github.com/The-Vibe-Company/armada/issues/3867)) ([238cbb0](https://github.com/The-Vibe-Company/armada/commit/238cbb0c72dce70d8ed1f416efcb1261b476c02f))
* **usage:** resume_usage poll_limit_exceeded on staging after resume ([#3864](https://github.com/The-Vibe-Company/armada/issues/3864)) ([cab93f3](https://github.com/The-Vibe-Company/armada/commit/cab93f38b60eceac8cd2b3cf5fb6717d866fd665))


### Code Refactoring

* **cli:** admin commands become dashboard-only ([#3759](https://github.com/The-Vibe-Company/armada/issues/3759)) ([1db0219](https://github.com/The-Vibe-Company/armada/commit/1db02191352cd81cc5050c600e392badaa61b85a))
* **cli:** admin commands become dashboard-only ([#3762](https://github.com/The-Vibe-Company/armada/issues/3762)) ([a34bf6d](https://github.com/The-Vibe-Company/armada/commit/a34bf6df13d27b2c6a828e2e7ce9e11913d34af0))
* **cli:** admin commands become dashboard-only ([#3765](https://github.com/The-Vibe-Company/armada/issues/3765)) ([da0689a](https://github.com/The-Vibe-Company/armada/commit/da0689ad7045d6f7b7276ef6d2516c8908db0526))
* **cli:** admin commands become dashboard-only ([#3767](https://github.com/The-Vibe-Company/armada/issues/3767)) ([08fab2e](https://github.com/The-Vibe-Company/armada/commit/08fab2e7cf04ed0677739782fb1d2f667c2a39aa))

## [5.0.0](https://github.com/The-Vibe-Company/armada/compare/v4.0.0...v5.0.0) (2026-11-20)


### ⚠ BREAKING CHANGES

* **sdk:** SDK types inferred from the contract ([#3581](https://github.com/The-Vibe-Company/armada/issues/3581))

### Features

* **accounts:** make a model account private or share it with the organization ([#3573](https://github.com/The-Vibe-Company/armada/issues/3573)) ([0a4dd54](https://github.com/The-Vibe-Company/armada/commit/0a4dd543e1e84efcbd01b3bc72667868f02221fd))
* **accounts:** make a model account private or share it with the organization ([#3576](https://github.com/The-Vibe-Company/armada/issues/3576)) ([874a26f](https://github.com/The-Vibe-Company/armada/commit/874a26f5c00635a4d078fbc6df98c9ae2f3ed120))
* **accounts:** make a model account private or share it with the organization ([#3584](https://github.com/The-Vibe-Company/armada/issues/3584)) ([658fbc9](https://github.com/The-Vibe-Company/armada/commit/658fbc942f2d0fadbbe0f8e6b11af003b078d871))
* **accounts:** make a model account private or share it with the organization ([#3587](https://github.com/The-Vibe-Company/armada/issues/3587)) ([7391679](https://github.com/The-Vibe-Company/armada/commit/7391679d6c397a7bf24e7abdeedb0c59fce16ba9))
* **auth:** API keys for agents: create, list and revoke from the dashboard and the CLI ([#3562](https://github.com/The-Vibe-Company/armada/issues/3562)) ([3c87af0](https://github.com/The-Vibe-Company/armada/commit/3c87af024c6a755f52e62e91977a422276a8ee2a))
* **cli:** armada login opens one browser link; the browser authenticates the CLI (device flow) ([#3558](https://github.com/The-Vibe-Company/armada/issues/3558)) ([e3ddd2b](https://github.com/The-Vibe-Company/armada/commit/e3ddd2b2f7e117b5e453c99dcc68072c16b9dcba))
* **cli:** armada login opens one browser link; the browser authenticates the CLI (device flow) ([#3590](https://github.com/The-Vibe-Company/armada/issues/3590)) ([aa188d1](https://github.com/The-Vibe-Company/armada/commit/aa188d11b76c774c489b6f999325bfa1396c8a6d))
* **sdk:** list, interrupt, steer, exec, outputs and viewer token ([#3613](https://github.com/The-Vibe-Company/armada/issues/3613)) ([e2b1b5c](https://github.com/The-Vibe-Company/armada/commit/e2b1b5c02f8491ac81513c6e8658c67bb4d6090b))
* **sdk:** SDK types inferred from the contract ([#3581](https://github.com/The-Vibe-Company/armada/issues/3581)) ([b0d20b9](https://github.com/The-Vibe-Company/armada/commit/b0d20b937907299f2b085260ace85eff00bc80fd))


### Bug Fixes

* **api:** publish a machine-validatable SSE cursor maximum ([#3604](https://github.com/The-Vibe-Company/armada/issues/3604)) ([9099158](https://github.com/The-Vibe-Company/armada/commit/90991588c161f721138cec78d464862f74f0e649))
* **auth:** device login needs ARMADA_CLI_CONSENT_KEY on both server and dashboard, undocumented and unchecked ([#3608](https://github.com/The-Vibe-Company/armada/issues/3608)) ([e89d3b5](https://github.com/The-Vibe-Company/armada/commit/e89d3b594e2cda7c2b862c83af1f70d51f4ead48))
* **db:** keep SQL-standard routine bodies within their migration statement ([#3606](https://github.com/The-Vibe-Company/armada/issues/3606)) ([92834e6](https://github.com/The-Vibe-Company/armada/commit/92834e65cef9d3a068a9a2413da5c796bd69729e))
* **db:** staging refuses function-level custom settings in the account scope migrations ([#3595](https://github.com/The-Vibe-Company/armada/issues/3595)) ([dc41665](https://github.com/The-Vibe-Company/armada/commit/dc41665690d0bc914b4ada1a12fadc2ab7d4b14d))
* **docker-host:** reclaim dead Docker restore helpers ([#3607](https://github.com/The-Vibe-Company/armada/issues/3607)) ([a3d8cc9](https://github.com/The-Vibe-Company/armada/commit/a3d8cc91cdd9168fa7f5eacab290f9fbc3e42402))
* **docker:** settle the preceding turn after a native auth writer busy refusal ([#3611](https://github.com/The-Vibe-Company/armada/issues/3611)) ([a761576](https://github.com/The-Vibe-Company/armada/commit/a76157612551263169a2324a5c24b7fb3a8f411c))
* **release:** production deploy crash-looped on missing Modal runtime variables the release config check never verified ([#3555](https://github.com/The-Vibe-Company/armada/issues/3555)) ([547ec27](https://github.com/The-Vibe-Company/armada/commit/547ec27986a2a97288a2aa0e47e7c1a699f10860))
* **release:** reconcile step gets 403 labelling the version PR after the release is created ([#3535](https://github.com/The-Vibe-Company/armada/issues/3535)) ([6a29be3](https://github.com/The-Vibe-Company/armada/commit/6a29be35a3f8da1de8c1ec66aaf3de7fc180fc9a))
* **release:** recovery that reuses receipts reaches production approval ([#3540](https://github.com/The-Vibe-Company/armada/issues/3540)) ([480b52e](https://github.com/The-Vibe-Company/armada/commit/480b52e9b39cdb88a4a25df7d7cea5299ffd26dd))
* **runtime:** GitHub git/gh wrappers require /usr/bin/python3, so runtime launches fail on goldens without python3 ([#3552](https://github.com/The-Vibe-Company/armada/issues/3552)) ([0f79b9c](https://github.com/The-Vibe-Company/armada/commit/0f79b9cbcad871337d31c2266783f9738f1cbfbb))
* **runtime:** GitHub git/gh wrappers require /usr/bin/python3, so runtime launches fail on goldens without python3 ([#3560](https://github.com/The-Vibe-Company/armada/issues/3560)) ([a18aef6](https://github.com/The-Vibe-Company/armada/commit/a18aef64df1c816800f802d475203c72a3ef2a94))
* **runtime:** GitHub git/gh wrappers require /usr/bin/python3, so runtime launches fail on goldens without python3 ([#3567](https://github.com/The-Vibe-Company/armada/issues/3567)) ([c567cdf](https://github.com/The-Vibe-Company/armada/commit/c567cdf006a51f730d0e87f96df312da5ca05861))
* **runtime:** GitHub git/gh wrappers require /usr/bin/python3, so runtime launches fail on goldens without python3 ([#3574](https://github.com/The-Vibe-Company/armada/issues/3574)) ([e62c525](https://github.com/The-Vibe-Company/armada/commit/e62c5255a8db80143b8008ab3e0e4cef3121e905))
* **server:** startup blocks /healthz on failing Modal artifact warming, so every staging deploy times out ([#3624](https://github.com/The-Vibe-Company/armada/issues/3624)) ([c61639b](https://github.com/The-Vibe-Company/armada/commit/c61639bed5c6993ebde794a42d4341dbb2231bb5))
* **smoke:** reaper evidence check fails whenever the previous staging deployment lived shorter than a reaper pass ([#3629](https://github.com/The-Vibe-Company/armada/issues/3629)) ([b9e8b5f](https://github.com/The-Vibe-Company/armada/commit/b9e8b5f7881d94913e65facb3d8a71fc3be63e25))
* **smoke:** release smoke red on scoped_child_stop (scoped_stop_unproven) and lifecycle resume_usage ([#3634](https://github.com/The-Vibe-Company/armada/issues/3634)) ([7546dda](https://github.com/The-Vibe-Company/armada/commit/7546ddae63c1b69860e12da2ae378946e02a8a6b))

## [4.0.0](https://github.com/The-Vibe-Company/armada/compare/v3.0.0...v4.0.0) (2026-11-19)


### ⚠ BREAKING CHANGES

* **mcp:** MCP is a projection of agent-audience operations ([#3314](https://github.com/The-Vibe-Company/armada/issues/3314))
* **mcp:** MCP is a projection of agent-audience operations ([#3297](https://github.com/The-Vibe-Company/armada/issues/3297))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3265](https://github.com/The-Vibe-Company/armada/issues/3265))
* **mcp:** MCP is a projection of agent-audience operations ([#3276](https://github.com/The-Vibe-Company/armada/issues/3276))
* **mcp:** MCP is a projection of agent-audience operations ([#3260](https://github.com/The-Vibe-Company/armada/issues/3260))
* **mcp:** MCP is a projection of agent-audience operations ([#3233](https://github.com/The-Vibe-Company/armada/issues/3233))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3241](https://github.com/The-Vibe-Company/armada/issues/3241))
* **server:** Boat launches use the runtime by default ([#3163](https://github.com/The-Vibe-Company/armada/issues/3163))
* **server:** Modal launches use the runtime by default ([#3128](https://github.com/The-Vibe-Company/armada/issues/3128))
* **docker-host:** one daemon protocol version, server accepts N and N-1 ([#3109](https://github.com/The-Vibe-Company/armada/issues/3109))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3070](https://github.com/The-Vibe-Company/armada/issues/3070))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3072](https://github.com/The-Vibe-Company/armada/issues/3072))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3069](https://github.com/The-Vibe-Company/armada/issues/3069))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3062](https://github.com/The-Vibe-Company/armada/issues/3062))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3063](https://github.com/The-Vibe-Company/armada/issues/3063))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3056](https://github.com/The-Vibe-Company/armada/issues/3056))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3058](https://github.com/The-Vibe-Company/armada/issues/3058))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3053](https://github.com/The-Vibe-Company/armada/issues/3053))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3048](https://github.com/The-Vibe-Company/armada/issues/3048))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3046](https://github.com/The-Vibe-Company/armada/issues/3046))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3041](https://github.com/The-Vibe-Company/armada/issues/3041))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3042](https://github.com/The-Vibe-Company/armada/issues/3042))
* **api:** one launch schema in @armada/core/contract ([#3038](https://github.com/The-Vibe-Company/armada/issues/3038))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3036](https://github.com/The-Vibe-Company/armada/issues/3036))
* **api:** one launch schema in @armada/core/contract ([#3033](https://github.com/The-Vibe-Company/armada/issues/3033))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3029](https://github.com/The-Vibe-Company/armada/issues/3029))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3021](https://github.com/The-Vibe-Company/armada/issues/3021))
* **api:** one launch schema in @armada/core/contract ([#3023](https://github.com/The-Vibe-Company/armada/issues/3023))
* **api:** one conversation per sandbox ([#3016](https://github.com/The-Vibe-Company/armada/issues/3016))
* **api:** one conversation per sandbox ([#3012](https://github.com/The-Vibe-Company/armada/issues/3012))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3007](https://github.com/The-Vibe-Company/armada/issues/3007))
* **api:** one conversation per sandbox ([#3000](https://github.com/The-Vibe-Company/armada/issues/3000))
* **api:** one launch schema in @armada/core/contract ([#2999](https://github.com/The-Vibe-Company/armada/issues/2999))
* **api:** one launch schema in @armada/core/contract ([#2993](https://github.com/The-Vibe-Company/armada/issues/2993))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2982](https://github.com/The-Vibe-Company/armada/issues/2982))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2974](https://github.com/The-Vibe-Company/armada/issues/2974))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2964](https://github.com/The-Vibe-Company/armada/issues/2964))
* **api:** share the Docker launch request contract ([#2922](https://github.com/The-Vibe-Company/armada/issues/2922))
* **api:** one conversation per sandbox ([#2920](https://github.com/The-Vibe-Company/armada/issues/2920))

### Features

* **accounts:** ordered account pools per user and harness ([#3049](https://github.com/The-Vibe-Company/armada/issues/3049)) ([599451a](https://github.com/The-Vibe-Company/armada/commit/599451ad88f516ffba0cb6cc2beb182f4035a71e))
* **accounts:** skip accounts exhausted until their reset ([#3054](https://github.com/The-Vibe-Company/armada/issues/3054)) ([b561203](https://github.com/The-Vibe-Company/armada/commit/b56120315c836839c73f68ebac380e94c8d2a4ce))
* **accounts:** skip accounts exhausted until their reset ([#3060](https://github.com/The-Vibe-Company/armada/issues/3060)) ([cae26a6](https://github.com/The-Vibe-Company/armada/commit/cae26a697c3e2b6d26de7040f17db1fe5b400e5e))
* **accounts:** skip accounts exhausted until their reset ([#3067](https://github.com/The-Vibe-Company/armada/issues/3067)) ([aa60f93](https://github.com/The-Vibe-Company/armada/commit/aa60f936fb2c79cf8de17be5b98182faa485614c))
* **accounts:** skip accounts exhausted until their reset ([#3073](https://github.com/The-Vibe-Company/armada/issues/3073)) ([2d173ff](https://github.com/The-Vibe-Company/armada/commit/2d173ff4da9f53f6b389db42420797e76eb029d8))
* **accounts:** skip accounts exhausted until their reset ([#3076](https://github.com/The-Vibe-Company/armada/issues/3076)) ([87a5f62](https://github.com/The-Vibe-Company/armada/commit/87a5f628beab62ee804f1001743e0b6a15f3e72d))
* **accounts:** skip accounts exhausted until their reset ([#3138](https://github.com/The-Vibe-Company/armada/issues/3138)) ([46c21f9](https://github.com/The-Vibe-Company/armada/commit/46c21f9b23cb76b3c64a9da8ce94a521f64d71d1))
* **accounts:** skip accounts exhausted until their reset ([#3149](https://github.com/The-Vibe-Company/armada/issues/3149)) ([1c4321c](https://github.com/The-Vibe-Company/armada/commit/1c4321cc9685d2386cea1c8ce2277654eb9348eb))
* **api:** GET /api/v1/events as an SSE fetch stream ([#3402](https://github.com/The-Vibe-Company/armada/issues/3402)) ([63b08ab](https://github.com/The-Vibe-Company/armada/commit/63b08abddaab670c59a0bb54c9aad7f00fae8309))
* **api:** inbound trigger endpoint ([#3017](https://github.com/The-Vibe-Company/armada/issues/3017)) ([2b6b42c](https://github.com/The-Vibe-Company/armada/commit/2b6b42c533faef56e2cf239cdf833d7b3ba6fe63))
* **api:** one conversation per sandbox ([#2920](https://github.com/The-Vibe-Company/armada/issues/2920)) ([77b9b84](https://github.com/The-Vibe-Company/armada/commit/77b9b8423a90b85d9ae3b147766cfa629f164aff))
* **api:** one conversation per sandbox ([#3000](https://github.com/The-Vibe-Company/armada/issues/3000)) ([8f31801](https://github.com/The-Vibe-Company/armada/commit/8f318012c88050eaab268a524508885e67a647c8))
* **api:** one conversation per sandbox ([#3012](https://github.com/The-Vibe-Company/armada/issues/3012)) ([3c77cc2](https://github.com/The-Vibe-Company/armada/commit/3c77cc244ae298a27c507c78e4f895a19d3fed36))
* **api:** one conversation per sandbox ([#3016](https://github.com/The-Vibe-Company/armada/issues/3016)) ([1f40eea](https://github.com/The-Vibe-Company/armada/commit/1f40eea8ba5b20586d12fdfd5f093d2f17988543))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3042](https://github.com/The-Vibe-Company/armada/issues/3042)) ([b68f9c4](https://github.com/The-Vibe-Company/armada/commit/b68f9c4476648f4c7b4125093e8cd1c5068bf166))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3048](https://github.com/The-Vibe-Company/armada/issues/3048)) ([33acccf](https://github.com/The-Vibe-Company/armada/commit/33acccf876c84ac504139e3fc8d91d872cbb3c40))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3058](https://github.com/The-Vibe-Company/armada/issues/3058)) ([1de9cac](https://github.com/The-Vibe-Company/armada/commit/1de9cacaa0ce88d63465cce8a230cb3131d9a993))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3062](https://github.com/The-Vibe-Company/armada/issues/3062)) ([84aefaf](https://github.com/The-Vibe-Company/armada/commit/84aefaf2c62b92e76b336dc81796b88eb3602014))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3070](https://github.com/The-Vibe-Company/armada/issues/3070)) ([29c3a73](https://github.com/The-Vibe-Company/armada/commit/29c3a7338b34c0224cfac99cb41c4595bf257e3f))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3241](https://github.com/The-Vibe-Company/armada/issues/3241)) ([05b8329](https://github.com/The-Vibe-Company/armada/commit/05b8329d6cf914b79a9c35e92b5103ef5e997b79))
* **api:** one launch response for three providers; Docker takes idempotencyKey and externalRef ([#3265](https://github.com/The-Vibe-Company/armada/issues/3265)) ([fddf2db](https://github.com/The-Vibe-Company/armada/commit/fddf2db8657b48959ac6676e1b1f697d2e2dcee9))
* **cli:** armada api escape hatch ([#2977](https://github.com/The-Vibe-Company/armada/issues/2977)) ([b5e1207](https://github.com/The-Vibe-Company/armada/commit/b5e12073a17b1f164aade77c39387dec806909ff))
* **dashboard:** launch a sandbox from a composer ([#2689](https://github.com/The-Vibe-Company/armada/issues/2689)) ([4d8581a](https://github.com/The-Vibe-Company/armada/commit/4d8581ae0f5f187e73cacd071f401d9340c6b856))
* **dashboard:** launch a sandbox from a composer ([#3181](https://github.com/The-Vibe-Company/armada/issues/3181)) ([5f12278](https://github.com/The-Vibe-Company/armada/commit/5f122780bd25a9c9676eb9bb8adba5cc73a7c08d))
* **dashboard:** manage inbound triggers ([#3026](https://github.com/The-Vibe-Company/armada/issues/3026)) ([90926d3](https://github.com/The-Vibe-Company/armada/commit/90926d3c9c5ffea0952fd2ab44b9783c7949a297))
* **dashboard:** manage inbound triggers ([#3028](https://github.com/The-Vibe-Company/armada/issues/3028)) ([7f5648f](https://github.com/The-Vibe-Company/armada/commit/7f5648fbc83ec03d3060970b142623c0e6f2ef75))
* **dashboard:** manage inbound triggers ([#3035](https://github.com/The-Vibe-Company/armada/issues/3035)) ([268ed26](https://github.com/The-Vibe-Company/armada/commit/268ed26fc3946d2b1e1090e13da9d5c0f3d2b89a))
* **dashboard:** manage inbound triggers ([#3039](https://github.com/The-Vibe-Company/armada/issues/3039)) ([c98e201](https://github.com/The-Vibe-Company/armada/commit/c98e20176a5d0ea4133c293ac0d5cb7995859c64))
* **dashboard:** manage inbound triggers ([#3047](https://github.com/The-Vibe-Company/armada/issues/3047)) ([27b73f5](https://github.com/The-Vibe-Company/armada/commit/27b73f56a02990e07c0a91fcc7cc5164e57a1f03))
* **db:** event_log fed by transitions and runtime events ([#3284](https://github.com/The-Vibe-Company/armada/issues/3284)) ([fbcea6e](https://github.com/The-Vibe-Company/armada/commit/fbcea6e2969392a491d3da3a0cc82256e415c2cf))
* **db:** minimal jobs table with one lease per sandbox ([#3008](https://github.com/The-Vibe-Company/armada/issues/3008)) ([8948a35](https://github.com/The-Vibe-Company/armada/commit/8948a35a36f3a4b0eae64e7a313da267b9e45ee0))
* **db:** sandbox_transition() and the mandatory journal ([#3212](https://github.com/The-Vibe-Company/armada/issues/3212)) ([67d096d](https://github.com/The-Vibe-Company/armada/commit/67d096dd0890ed23f1efe8305bd673efe04af7fe))
* **docker-host:** container inventory for the reaper ([#2918](https://github.com/The-Vibe-Company/armada/issues/2918)) ([4f0a499](https://github.com/The-Vibe-Company/armada/commit/4f0a49904a3d29d9a76b84190a68c964ad532d76))
* **docker-host:** container inventory for the reaper ([#3024](https://github.com/The-Vibe-Company/armada/issues/3024)) ([622da23](https://github.com/The-Vibe-Company/armada/commit/622da23029fa6d3c973c6124b7306c9465381173))
* **docker-host:** container inventory for the reaper ([#3027](https://github.com/The-Vibe-Company/armada/issues/3027)) ([b6fda81](https://github.com/The-Vibe-Company/armada/commit/b6fda81b86f242506fe8a6d1e287ba59bc8437de))
* **docker-host:** container inventory for the reaper ([#3032](https://github.com/The-Vibe-Company/armada/issues/3032)) ([3b50b93](https://github.com/The-Vibe-Company/armada/commit/3b50b9324cb05da3d1fe5b35113eaad22fdb2634))
* **docker-host:** one daemon protocol version, server accepts N and N-1 ([#3109](https://github.com/The-Vibe-Company/armada/issues/3109)) ([a9ed6f5](https://github.com/The-Vibe-Company/armada/commit/a9ed6f5a8a89973bb18d63773bc3af99cbf02b9c))
* **provider-boat:** inventory listing for the reaper ([#3088](https://github.com/The-Vibe-Company/armada/issues/3088)) ([c8fbd4f](https://github.com/The-Vibe-Company/armada/commit/c8fbd4fd17dbc7da4dbb6b7b4a092cd1aec87ddc))
* **runtime:** allow pinned stdio MCP servers on the runtime path ([#2966](https://github.com/The-Vibe-Company/armada/issues/2966)) ([033d0e3](https://github.com/The-Vibe-Company/armada/commit/033d0e34934312f0613ee8284d86e467198510cb))
* **runtime:** allow pinned stdio MCP servers on the runtime path ([#2979](https://github.com/The-Vibe-Company/armada/issues/2979)) ([6a82670](https://github.com/The-Vibe-Company/armada/commit/6a826705ad88ebe5a621dd6fb0c623f52019c5f3))
* **runtime:** allow pinned stdio MCP servers on the runtime path ([#2987](https://github.com/The-Vibe-Company/armada/issues/2987)) ([4567777](https://github.com/The-Vibe-Company/armada/commit/456777764b7a47da1f5aa22b4839e9080dc404ab))
* **runtime:** deliver raw application secrets through the runtime on Boat ([#3103](https://github.com/The-Vibe-Company/armada/issues/3103)) ([dd0c676](https://github.com/The-Vibe-Company/armada/commit/dd0c67694d57bf108877ec796b2504834895ca95))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#2967](https://github.com/The-Vibe-Company/armada/issues/2967)) ([d2a8cdd](https://github.com/The-Vibe-Company/armada/commit/d2a8cdd9f5e30226f7ed1e566a507b85f0f8baaf))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#2978](https://github.com/The-Vibe-Company/armada/issues/2978)) ([a090925](https://github.com/The-Vibe-Company/armada/commit/a090925f559cef5314981da32260db479fed3a89))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#2986](https://github.com/The-Vibe-Company/armada/issues/2986)) ([97ecc61](https://github.com/The-Vibe-Company/armada/commit/97ecc6109918f0b04353889aaeb5febd6c5009b6))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3005](https://github.com/The-Vibe-Company/armada/issues/3005)) ([f53def4](https://github.com/The-Vibe-Company/armada/commit/f53def4f9d3804380d757b06aa50d5d0cb457f21))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3022](https://github.com/The-Vibe-Company/armada/issues/3022)) ([9263bcf](https://github.com/The-Vibe-Company/armada/commit/9263bcf64941ee5769ce6a84acf5d65d1c791e2d))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3031](https://github.com/The-Vibe-Company/armada/issues/3031)) ([1d10bfa](https://github.com/The-Vibe-Company/armada/commit/1d10bfa062b17b795959be54265a945a5d448bb2))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3037](https://github.com/The-Vibe-Company/armada/issues/3037)) ([a6b5abd](https://github.com/The-Vibe-Company/armada/commit/a6b5abd5b1ea67c8d85af9e4bf23607b95d772e5))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3043](https://github.com/The-Vibe-Company/armada/issues/3043)) ([7896b46](https://github.com/The-Vibe-Company/armada/commit/7896b46069bb28250ff475c2f4bd9400e0bc28c6))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3050](https://github.com/The-Vibe-Company/armada/issues/3050)) ([1b3f8be](https://github.com/The-Vibe-Company/armada/commit/1b3f8be8ba33a05a58badefd35d7b03c0cc21b39))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3055](https://github.com/The-Vibe-Company/armada/issues/3055)) ([3df0fa9](https://github.com/The-Vibe-Company/armada/commit/3df0fa93ebc49aa3aecb50b33cc751d686096be0))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3064](https://github.com/The-Vibe-Company/armada/issues/3064)) ([f21c277](https://github.com/The-Vibe-Company/armada/commit/f21c2775ec9d8f083088dc28e2b24ff7484d9734))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3066](https://github.com/The-Vibe-Company/armada/issues/3066)) ([3a76b4d](https://github.com/The-Vibe-Company/armada/commit/3a76b4d26c7eefcc3051758adfc7ef449fe1069b))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3071](https://github.com/The-Vibe-Company/armada/issues/3071)) ([b82d27a](https://github.com/The-Vibe-Company/armada/commit/b82d27a3511a8e553d292a40963ba257b31c3f65))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3074](https://github.com/The-Vibe-Company/armada/issues/3074)) ([66d5f5c](https://github.com/The-Vibe-Company/armada/commit/66d5f5c5a82c099c5df2e4c3de408585aa5e3633))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3077](https://github.com/The-Vibe-Company/armada/issues/3077)) ([840718c](https://github.com/The-Vibe-Company/armada/commit/840718ce986869fcdc970b45c690d66143d4c0f1))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3078](https://github.com/The-Vibe-Company/armada/issues/3078)) ([7a888ec](https://github.com/The-Vibe-Company/armada/commit/7a888ec3236dbbbe4e463039f35322e1073395af))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3083](https://github.com/The-Vibe-Company/armada/issues/3083)) ([171031e](https://github.com/The-Vibe-Company/armada/commit/171031e04f6794466c6138185aa727b802ac2d00))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3084](https://github.com/The-Vibe-Company/armada/issues/3084)) ([83183bc](https://github.com/The-Vibe-Company/armada/commit/83183bca5f2d0abb33f94837490fda290ec1e4c4))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3087](https://github.com/The-Vibe-Company/armada/issues/3087)) ([134125b](https://github.com/The-Vibe-Company/armada/commit/134125bbdd795c9ed0f52a5ded082f13432669ef))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#3090](https://github.com/The-Vibe-Company/armada/issues/3090)) ([db8ad7f](https://github.com/The-Vibe-Company/armada/commit/db8ad7f7befc2db069d73be421d32268e48b0ff8))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#2968](https://github.com/The-Vibe-Company/armada/issues/2968)) ([6a90936](https://github.com/The-Vibe-Company/armada/commit/6a90936398cc56816d0710beed7cc2f6e7163eab))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#2984](https://github.com/The-Vibe-Company/armada/issues/2984)) ([276d4a5](https://github.com/The-Vibe-Company/armada/commit/276d4a562962b5cf26c173230b6d457b315894b2))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#2988](https://github.com/The-Vibe-Company/armada/issues/2988)) ([e5a2b43](https://github.com/The-Vibe-Company/armada/commit/e5a2b4391b06e91c5da955a2400851f953754400))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#3082](https://github.com/The-Vibe-Company/armada/issues/3082)) ([346897d](https://github.com/The-Vibe-Company/armada/commit/346897d6f11620d1ba820190bfa98f08b6442752))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#3085](https://github.com/The-Vibe-Company/armada/issues/3085)) ([bcd1931](https://github.com/The-Vibe-Company/armada/commit/bcd19312f59b5883606fc9f3b38d467bd28a4e2e))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#3125](https://github.com/The-Vibe-Company/armada/issues/3125)) ([bde98ac](https://github.com/The-Vibe-Company/armada/commit/bde98ac49576b162fb7184b4844baac4fdd28d19))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#3129](https://github.com/The-Vibe-Company/armada/issues/3129)) ([288aa80](https://github.com/The-Vibe-Company/armada/commit/288aa8090d0cb4b5f89b0cf9d426ad9c141e7ee4))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#3137](https://github.com/The-Vibe-Company/armada/issues/3137)) ([39a62e9](https://github.com/The-Vibe-Company/armada/commit/39a62e91cdd021243086474940ffea3d26dc2422))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#3144](https://github.com/The-Vibe-Company/armada/issues/3144)) ([2eeeacb](https://github.com/The-Vibe-Company/armada/commit/2eeeacba400f511e3d560ecc5cb612e3de62da3c))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#3153](https://github.com/The-Vibe-Company/armada/issues/3153)) ([eb2a1b9](https://github.com/The-Vibe-Company/armada/commit/eb2a1b9e40270a6dc708ad8b0316c283a1483987))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#3158](https://github.com/The-Vibe-Company/armada/issues/3158)) ([388f218](https://github.com/The-Vibe-Company/armada/commit/388f2184ba3da368fa1193b42391a3c31838ad79))
* **server:** Boat launches use the runtime by default ([#3163](https://github.com/The-Vibe-Company/armada/issues/3163)) ([978aaec](https://github.com/The-Vibe-Company/armada/commit/978aaec25524e94c4674a309fcdeaf87576b6299))
* **server:** Modal launches use the runtime by default ([#3128](https://github.com/The-Vibe-Company/armada/issues/3128)) ([b3097c2](https://github.com/The-Vibe-Company/armada/commit/b3097c2ad87465617bb194ead848f89b5f2a135d))
* **server:** one jobs runner (claim, renew, fence, complete) ([#3013](https://github.com/The-Vibe-Company/armada/issues/3013)) ([f3a18e7](https://github.com/The-Vibe-Company/armada/commit/f3a18e77f779c84934a10a115fb69e7521720845))
* **server:** provider inventory reaper ([#2971](https://github.com/The-Vibe-Company/armada/issues/2971)) ([254ca3e](https://github.com/The-Vibe-Company/armada/commit/254ca3e57c9f36a2b433d51ca37e6610e6892501))
* **server:** provider inventory reaper ([#3089](https://github.com/The-Vibe-Company/armada/issues/3089)) ([e798f3a](https://github.com/The-Vibe-Company/armada/commit/e798f3a0c896b87dc3616706eacd108d3084cb20))
* **smoke:** a scripted model account on staging for the lanes that need a tool call ([#3098](https://github.com/The-Vibe-Company/armada/issues/3098)) ([ea11c75](https://github.com/The-Vibe-Company/armada/commit/ea11c750e2eeb6478676b172f48eb66aaf121c63))
* **smoke:** a scripted model account on staging for the lanes that need a tool call ([#3108](https://github.com/The-Vibe-Company/armada/issues/3108)) ([a2b5387](https://github.com/The-Vibe-Company/armada/commit/a2b538708c3f8f081b27c2c9ef196707aefd6318))
* **usage:** per-account monthly spend ledger ([#3051](https://github.com/The-Vibe-Company/armada/issues/3051)) ([48f8d2c](https://github.com/The-Vibe-Company/armada/commit/48f8d2c8da075a1567328526443510c9c72c0221))
* **usage:** per-account monthly spend ledger ([#3059](https://github.com/The-Vibe-Company/armada/issues/3059)) ([7ea46a1](https://github.com/The-Vibe-Company/armada/commit/7ea46a102bbbe4d470a3781df904faef50884786))
* **usage:** per-account monthly spend ledger ([#3065](https://github.com/The-Vibe-Company/armada/issues/3065)) ([5af757a](https://github.com/The-Vibe-Company/armada/commit/5af757a3b683339a10aa7298b5b7e1b45ee89a4f))
* **usage:** per-account monthly spend ledger ([#3068](https://github.com/The-Vibe-Company/armada/issues/3068)) ([760b141](https://github.com/The-Vibe-Company/armada/commit/760b141f854a0289bbd4be366ff258929a2fa141))


### Bug Fixes

* **db:** apply the Langfuse export jobs migration inside a transaction ([#3373](https://github.com/The-Vibe-Company/armada/issues/3373)) ([430bab3](https://github.com/The-Vibe-Company/armada/commit/430bab3da52bbcbbdd9abd0c3177901ac5e54f76))
* **db:** apply the two lock-taking migrations inside a transaction ([#3331](https://github.com/The-Vibe-Company/armada/issues/3331)) ([60e6134](https://github.com/The-Vibe-Company/armada/commit/60e613456c37e1b387e9b9709b668a1a6c2c59d0))
* **github:** sandbox GitHub credentials not renewed after a long turn or resume ([#3025](https://github.com/The-Vibe-Company/armada/issues/3025)) ([0220f24](https://github.com/The-Vibe-Company/armada/commit/0220f2428a8b1ade4e61d6754a30efc531aa620d))
* **launch:** Modal launches time out at the smoke's 60 s request bound since the runtime default ([#3151](https://github.com/The-Vibe-Company/armada/issues/3151)) ([ddbaab4](https://github.com/The-Vibe-Company/armada/commit/ddbaab476a98c2ce3beabbba3e1225a4f52bf5fa))
* **launch:** Modal launches time out at the smoke's 60 s request bound since the runtime default ([#3167](https://github.com/The-Vibe-Company/armada/issues/3167)) ([fba4169](https://github.com/The-Vibe-Company/armada/commit/fba416970f3f7c3d5464e0fb23046743e8951633))
* **launch:** Modal launches time out at the smoke's 60 s request bound since the runtime default ([#3210](https://github.com/The-Vibe-Company/armada/issues/3210)) ([57aed49](https://github.com/The-Vibe-Company/armada/commit/57aed4915d69f91a2f21336e51f859d1ed45fd3c))
* **launch:** reconcile a scoped child stop after a lost checkpoint response ([#3192](https://github.com/The-Vibe-Company/armada/issues/3192)) ([0ca6276](https://github.com/The-Vibe-Company/armada/commit/0ca627600e65c3ebb64e7a0c3340467fb8d594be))
* **launch:** scoped child launches are refused since Modal defaults to the runtime ([#3147](https://github.com/The-Vibe-Company/armada/issues/3147)) ([6aec8c3](https://github.com/The-Vibe-Company/armada/commit/6aec8c382bd74fc6d3a7c0fb84dc731c4d30ec6b))
* **launch:** scoped child launches are refused since Modal defaults to the runtime ([#3157](https://github.com/The-Vibe-Company/armada/issues/3157)) ([64fa24b](https://github.com/The-Vibe-Company/armada/commit/64fa24b1477bbf3285e1f51721a9deb61131c085))
* **launch:** scoped child launches are refused since Modal defaults to the runtime ([#3168](https://github.com/The-Vibe-Company/armada/issues/3168)) ([af8386d](https://github.com/The-Vibe-Company/armada/commit/af8386d039fd68a0b38e66997b1d364aba10f74c))
* **launch:** scoped child launches are refused since Modal defaults to the runtime ([#3173](https://github.com/The-Vibe-Company/armada/issues/3173)) ([575a953](https://github.com/The-Vibe-Company/armada/commit/575a95304f66e5aa6d44641fa312d405eb244e35))
* **launch:** scoped child launches are refused since Modal defaults to the runtime ([#3186](https://github.com/The-Vibe-Company/armada/issues/3186)) ([980e865](https://github.com/The-Vibe-Company/armada/commit/980e865bb96c22c3bd4c9f38d67799fec476fe22))
* **launch:** scoped child launches are refused since Modal defaults to the runtime ([#3211](https://github.com/The-Vibe-Company/armada/issues/3211)) ([8939409](https://github.com/The-Vibe-Company/armada/commit/8939409019d438280884f253f58e7908918d0067))
* **launch:** scoped child launches are refused since Modal defaults to the runtime ([#3251](https://github.com/The-Vibe-Company/armada/issues/3251)) ([5b8b883](https://github.com/The-Vibe-Company/armada/commit/5b8b883efcffe11b455025508d49f746a7b7acde))
* **lifecycle:** extend and dirty-stop preservation fail on runtime Modal sandboxes ([#3148](https://github.com/The-Vibe-Company/armada/issues/3148)) ([cec765b](https://github.com/The-Vibe-Company/armada/commit/cec765b4525ab831ecba459401b0239dd75a7b5c))
* **lifecycle:** extend and dirty-stop preservation fail on runtime Modal sandboxes ([#3160](https://github.com/The-Vibe-Company/armada/issues/3160)) ([569b9ad](https://github.com/The-Vibe-Company/armada/commit/569b9ad405eabf31b0007a8ad22d32db58498c8b))
* **lifecycle:** extend and dirty-stop preservation fail on runtime Modal sandboxes ([#3165](https://github.com/The-Vibe-Company/armada/issues/3165)) ([804b150](https://github.com/The-Vibe-Company/armada/commit/804b150a76ad0ce9afac01073d9196bef49fc766))
* **lifecycle:** extend and dirty-stop preservation fail on runtime Modal sandboxes ([#3175](https://github.com/The-Vibe-Company/armada/issues/3175)) ([6d6d35b](https://github.com/The-Vibe-Company/armada/commit/6d6d35b9e6d6ea0cc8711fc13366aa12319eba3f))
* **outputs:** name the cause of collector_failed on running Modal sandboxes ([#2955](https://github.com/The-Vibe-Company/armada/issues/2955)) ([8bfafd7](https://github.com/The-Vibe-Company/armada/commit/8bfafd7b67853e1a9aa7a3873a352eca52223e8f))
* **providers:** fence native pull-request scan exec by physical generation ([#3348](https://github.com/The-Vibe-Company/armada/issues/3348)) ([7dc693a](https://github.com/The-Vibe-Company/armada/commit/7dc693adb0a9517244585c4538232e8da5cb097d))
* **runtime:** a Modal runtime sandbox stays running after its turn finishes since [#3313](https://github.com/The-Vibe-Company/armada/issues/3313) ([#3366](https://github.com/The-Vibe-Company/armada/issues/3366)) ([d231670](https://github.com/The-Vibe-Company/armada/commit/d2316704fe418ad9a5d396348d136807c77ad109))
* **runtime:** a runtime Modal sandbox never resumes on send after a user stop since the runtime default ([#3272](https://github.com/The-Vibe-Company/armada/issues/3272)) ([4258558](https://github.com/The-Vibe-Company/armada/commit/42585581142286a445443eec71c9793cc5182112))
* **runtime:** a U+2028 in Codex output kills Codex as harness_process_lost ([#3238](https://github.com/The-Vibe-Company/armada/issues/3238)) ([b61a181](https://github.com/The-Vibe-Company/armada/commit/b61a18183725aeb2b1091ae8960bbbd1028b2aef))
* **runtime:** preserve retained Modal and Docker resumes after enrolment refusal ([#3195](https://github.com/The-Vibe-Company/armada/issues/3195)) ([bde8f74](https://github.com/The-Vibe-Company/armada/commit/bde8f74cf822ddda307cc190db9155a0ceb86a83))
* **runtime:** preserve retained Modal and Docker resumes after enrolment refusal ([#3218](https://github.com/The-Vibe-Company/armada/issues/3218)) ([65c211b](https://github.com/The-Vibe-Company/armada/commit/65c211be8f5351c21b4649953c6b785ac0692bb4))
* **runtime:** preserve retained Modal and Docker resumes after enrolment refusal ([#3242](https://github.com/The-Vibe-Company/armada/issues/3242)) ([ccbb9c4](https://github.com/The-Vibe-Company/armada/commit/ccbb9c46c7cbc868485825e811a43140c4126764))
* **runtime:** preserve retained Modal and Docker resumes after enrolment refusal ([#3257](https://github.com/The-Vibe-Company/armada/issues/3257)) ([aa06693](https://github.com/The-Vibe-Company/armada/commit/aa066939f49d0e452d270658da7747d5dfbc9b71))
* **runtime:** preserve retained Modal and Docker resumes after enrolment refusal ([#3277](https://github.com/The-Vibe-Company/armada/issues/3277)) ([209f286](https://github.com/The-Vibe-Company/armada/commit/209f28654ce007f8da9a308d8ff63b9bd2b0ef9e))
* **runtime:** preserve retained Modal and Docker resumes after enrolment refusal ([#3298](https://github.com/The-Vibe-Company/armada/issues/3298)) ([b1d0a06](https://github.com/The-Vibe-Company/armada/commit/b1d0a060e9b316c0f9cc32318213852e398fe218))
* **runtime:** verify Boat retention before reopening unenrolled resume ([#2992](https://github.com/The-Vibe-Company/armada/issues/2992)) ([05cef3a](https://github.com/The-Vibe-Company/armada/commit/05cef3a95aa49bd90a785c4d08013f098170e23b))
* **runtime:** verify Boat retention before reopening unenrolled resume ([#2998](https://github.com/The-Vibe-Company/armada/issues/2998)) ([9773b5f](https://github.com/The-Vibe-Company/armada/commit/9773b5fad446655859cacdaaa38e304e2385041f))
* **scoped:** runtime Modal child launch refused before allocation and no_option first send rejected, causes unlogged ([#3362](https://github.com/The-Vibe-Company/armada/issues/3362)) ([7efbe46](https://github.com/The-Vibe-Company/armada/commit/7efbe46e077d7e3e2b6ad83b3fe53b1b6ecbd5cc))
* **scoped:** runtime Modal child launch refused before allocation and no_option first send rejected, causes unlogged ([#3386](https://github.com/The-Vibe-Company/armada/issues/3386)) ([4b7edb8](https://github.com/The-Vibe-Company/armada/commit/4b7edb8f8ed518279d0bcd6c40d9a295bb50e0c5))
* **server:** scope selector-free interrupt to the current native conversation ([#3185](https://github.com/The-Vibe-Company/armada/issues/3185)) ([10521a7](https://github.com/The-Vibe-Company/armada/commit/10521a78f4b6ccf2595c931369521b1f6589147d))
* **smoke:** github_refresh_unsupported fails with invalid_receipt on runtime Modal sandboxes ([#3208](https://github.com/The-Vibe-Company/armada/issues/3208)) ([2a89070](https://github.com/The-Vibe-Company/armada/commit/2a890705e89ee628ddc5cfd02c5fd5291ca43f20))
* **templates:** template variables reach sandbox exec on the runtime path ([#3146](https://github.com/The-Vibe-Company/armada/issues/3146)) ([060296e](https://github.com/The-Vibe-Company/armada/commit/060296eb51f2af52ec02180a0bf3f0935817aa00))
* **turns:** retry a first prompt refused by a transient admission conflict ([#3421](https://github.com/The-Vibe-Company/armada/issues/3421)) ([2b566ac](https://github.com/The-Vibe-Company/armada/commit/2b566ac3891ac9403133a30b8f05f9314ce6179b))


### Performance Improvements

* **launch:** attribute enrolled runtime startup and first event ([#2915](https://github.com/The-Vibe-Company/armada/issues/2915)) ([f51fe5e](https://github.com/The-Vibe-Company/armada/commit/f51fe5eb7879dfb6f6023fc885bb3e4709b334eb))
* **launch:** attribute every second of a Modal launch ([#2969](https://github.com/The-Vibe-Company/armada/issues/2969)) ([7204455](https://github.com/The-Vibe-Company/armada/commit/7204455fd356f47834a43a3df64c9442072b72c5))
* **launch:** attribute every second of a Modal launch ([#2980](https://github.com/The-Vibe-Company/armada/issues/2980)) ([91700f7](https://github.com/The-Vibe-Company/armada/commit/91700f7205a7c3ad3d4a43b2eb7df59a8a213d72))
* **modal:** measure a cold launch without snapshot (clone + init) ([#3081](https://github.com/The-Vibe-Company/armada/issues/3081)) ([3e2d27b](https://github.com/The-Vibe-Company/armada/commit/3e2d27b43362e8e743c293b0f29eb4fcb7aa1a59))


### Reverts

* **server:** Boat launches use the runtime by default ([#3163](https://github.com/The-Vibe-Company/armada/issues/3163)) ([#3170](https://github.com/The-Vibe-Company/armada/issues/3170)) ([cef08eb](https://github.com/The-Vibe-Company/armada/commit/cef08eb530d4adad071acac64c5c8e64563af938))


### Code Refactoring

* **api:** one launch schema in @armada/core/contract ([#2993](https://github.com/The-Vibe-Company/armada/issues/2993)) ([240908e](https://github.com/The-Vibe-Company/armada/commit/240908e2df95a88e40dc2ebb74f1c5f1de2c28f4))
* **api:** one launch schema in @armada/core/contract ([#2999](https://github.com/The-Vibe-Company/armada/issues/2999)) ([108068b](https://github.com/The-Vibe-Company/armada/commit/108068b9f59c3e842eac898d1c1c255abaf6d469))
* **api:** one launch schema in @armada/core/contract ([#3023](https://github.com/The-Vibe-Company/armada/issues/3023)) ([3bffdb9](https://github.com/The-Vibe-Company/armada/commit/3bffdb9ca0f00275e563942d3ebfa98fdae045d1))
* **api:** one launch schema in @armada/core/contract ([#3033](https://github.com/The-Vibe-Company/armada/issues/3033)) ([831be68](https://github.com/The-Vibe-Company/armada/commit/831be687131f4ebd02b7fd696f4a7751179ffe2f))
* **api:** one launch schema in @armada/core/contract ([#3038](https://github.com/The-Vibe-Company/armada/issues/3038)) ([df2c002](https://github.com/The-Vibe-Company/armada/commit/df2c002f540c0044f838591f9c03aaabba96af03))
* **api:** share the Docker launch request contract ([#2922](https://github.com/The-Vibe-Company/armada/issues/2922)) ([9f04c59](https://github.com/The-Vibe-Company/armada/commit/9f04c59054e4d5c2e5d9aebf1f592e0f972c1f78))
* **mcp:** MCP is a projection of agent-audience operations ([#3233](https://github.com/The-Vibe-Company/armada/issues/3233)) ([35a1558](https://github.com/The-Vibe-Company/armada/commit/35a15582d9a47a7b748353728fd461b13c03a3bb))
* **mcp:** MCP is a projection of agent-audience operations ([#3260](https://github.com/The-Vibe-Company/armada/issues/3260)) ([ddb3969](https://github.com/The-Vibe-Company/armada/commit/ddb39691a2d9cb931c2788269ad9f6664f33362e))
* **mcp:** MCP is a projection of agent-audience operations ([#3276](https://github.com/The-Vibe-Company/armada/issues/3276)) ([bdc5f09](https://github.com/The-Vibe-Company/armada/commit/bdc5f096acd58aa99d1525c534309c47d9e27e04))
* **mcp:** MCP is a projection of agent-audience operations ([#3297](https://github.com/The-Vibe-Company/armada/issues/3297)) ([902307c](https://github.com/The-Vibe-Company/armada/commit/902307c8af15f3e51b8b466f87fdcdb4a2b9b065))
* **mcp:** MCP is a projection of agent-audience operations ([#3314](https://github.com/The-Vibe-Company/armada/issues/3314)) ([8ef7869](https://github.com/The-Vibe-Company/armada/commit/8ef78697707f26e4cb178969d83967c99ccea394))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2964](https://github.com/The-Vibe-Company/armada/issues/2964)) ([3d9a6f5](https://github.com/The-Vibe-Company/armada/commit/3d9a6f57f6c3b9c6f31896eb962c12deb8a88f62))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2974](https://github.com/The-Vibe-Company/armada/issues/2974)) ([35af0a1](https://github.com/The-Vibe-Company/armada/commit/35af0a19db57a36290333e99965c383bca4efaed))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2982](https://github.com/The-Vibe-Company/armada/issues/2982)) ([59cf4d1](https://github.com/The-Vibe-Company/armada/commit/59cf4d1a03bb25817a8ecd6360731f8f665fddf8))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3007](https://github.com/The-Vibe-Company/armada/issues/3007)) ([cdc39bc](https://github.com/The-Vibe-Company/armada/commit/cdc39bcf389cfca33122458142023ab7c84fa51a))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3021](https://github.com/The-Vibe-Company/armada/issues/3021)) ([e964f42](https://github.com/The-Vibe-Company/armada/commit/e964f4208455dbb69d4bf668b0a63903bdacd7c3))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3029](https://github.com/The-Vibe-Company/armada/issues/3029)) ([2b1be7a](https://github.com/The-Vibe-Company/armada/commit/2b1be7afb5cca20b91841e2768fb1b3469492439))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3036](https://github.com/The-Vibe-Company/armada/issues/3036)) ([651780b](https://github.com/The-Vibe-Company/armada/commit/651780b1fa8c9cb430730ccf6e2b10104830f118))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3041](https://github.com/The-Vibe-Company/armada/issues/3041)) ([0ff0296](https://github.com/The-Vibe-Company/armada/commit/0ff02962c0467cc53f72372c513fbae54a0b41c5))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3046](https://github.com/The-Vibe-Company/armada/issues/3046)) ([de9363b](https://github.com/The-Vibe-Company/armada/commit/de9363b31f3c80617fd11b8dc11caababdbdb7e0))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3053](https://github.com/The-Vibe-Company/armada/issues/3053)) ([5b5b29a](https://github.com/The-Vibe-Company/armada/commit/5b5b29af789a132341d2806275f3542c32bfc830))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3056](https://github.com/The-Vibe-Company/armada/issues/3056)) ([00037d7](https://github.com/The-Vibe-Company/armada/commit/00037d769f7dfb7a3387504f993e22a5554f0028))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3063](https://github.com/The-Vibe-Company/armada/issues/3063)) ([572803b](https://github.com/The-Vibe-Company/armada/commit/572803b95fa267c2605981bf314d4a7e82230165))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3069](https://github.com/The-Vibe-Company/armada/issues/3069)) ([4090396](https://github.com/The-Vibe-Company/armada/commit/40903962ed06013658bfc75c281cc03e9dc86f10))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#3072](https://github.com/The-Vibe-Company/armada/issues/3072)) ([e4146c4](https://github.com/The-Vibe-Company/armada/commit/e4146c45fe49e55dd5b1fdd8728045b12f6d9a39))

## [3.0.0](https://github.com/The-Vibe-Company/armada/compare/v2.57.2...v3.0.0) (2026-11-18)


### ⚠ BREAKING CHANGES

* **launch:** refuse unbound legacy credentials with migration guidance ([#2917](https://github.com/The-Vibe-Company/armada/issues/2917))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2948](https://github.com/The-Vibe-Company/armada/issues/2948))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2939](https://github.com/The-Vibe-Company/armada/issues/2939))
* **mcp:** remove golden, template, variable, secret and skill-default tools from MCP ([#2932](https://github.com/The-Vibe-Company/armada/issues/2932))
* **mcp:** remove golden, template, variable, secret and skill-default tools from MCP ([#2929](https://github.com/The-Vibe-Company/armada/issues/2929))
* **api:** one launch schema in @armada/core/contract ([#2912](https://github.com/The-Vibe-Company/armada/issues/2912))
* **api:** one conversation per sandbox ([#2907](https://github.com/The-Vibe-Company/armada/issues/2907))
* **cli:** delete dead snapshot-maintenance commands and launch size-policy flags ([#2900](https://github.com/The-Vibe-Company/armada/issues/2900))
* **launch:** refuse unbound legacy credentials with migration guidance ([#2901](https://github.com/The-Vibe-Company/armada/issues/2901))
* **mcp:** remove golden, template, variable, secret and skill-default tools from MCP ([#2897](https://github.com/The-Vibe-Company/armada/issues/2897))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2899](https://github.com/The-Vibe-Company/armada/issues/2899))
* **mcp:** remove golden, template, variable, secret and skill-default tools from MCP ([#2862](https://github.com/The-Vibe-Company/armada/issues/2862))
* **api:** delete the -v1 launch routes and their version keys ([#2865](https://github.com/The-Vibe-Company/armada/issues/2865))

### Features

* **api:** one conversation per sandbox ([#2907](https://github.com/The-Vibe-Company/armada/issues/2907)) ([d725bb0](https://github.com/The-Vibe-Company/armada/commit/d725bb0fadfa82d7fa11bfb691ef96e2f341d6ac))
* **docker-host:** container inventory for the reaper ([#2891](https://github.com/The-Vibe-Company/armada/issues/2891)) ([f6c3e22](https://github.com/The-Vibe-Company/armada/commit/f6c3e224ac7eb759ed15672223efdb0bd66415ab))
* **launch:** refuse unbound legacy credentials with migration guidance ([#2901](https://github.com/The-Vibe-Company/armada/issues/2901)) ([22f9482](https://github.com/The-Vibe-Company/armada/commit/22f9482bd24c29cb456d30315d99872ac239f6b6))
* **launch:** refuse unbound legacy credentials with migration guidance ([#2917](https://github.com/The-Vibe-Company/armada/issues/2917)) ([be2aaa9](https://github.com/The-Vibe-Company/armada/commit/be2aaa98ab740c11b0b514c401fb97170b539a24))
* **models:** one generated model catalog ([#2911](https://github.com/The-Vibe-Company/armada/issues/2911)) ([41d5beb](https://github.com/The-Vibe-Company/armada/commit/41d5beb9c9284b7c12f1e43750ce7298b11be791))
* **provider-boat:** inventory listing for the reaper ([#2893](https://github.com/The-Vibe-Company/armada/issues/2893)) ([d97aa69](https://github.com/The-Vibe-Company/armada/commit/d97aa69e726bd4992203576c82a936d3784f6624))
* **provider-boat:** inventory listing for the reaper ([#2935](https://github.com/The-Vibe-Company/armada/issues/2935)) ([309934c](https://github.com/The-Vibe-Company/armada/commit/309934c3b3fc3a7178c659b9d2d0293b1ed6605e))
* **provider-boat:** inventory listing for the reaper ([#2941](https://github.com/The-Vibe-Company/armada/issues/2941)) ([f54318e](https://github.com/The-Vibe-Company/armada/commit/f54318e5f168f69d2d6514edc5f45933e23ead4d))
* **provider-modal:** inventory listing for the reaper ([#2898](https://github.com/The-Vibe-Company/armada/issues/2898)) ([15b019e](https://github.com/The-Vibe-Company/armada/commit/15b019e7f83cf55a6b747bf38b1c0cad63a8e70f))
* **provider-modal:** inventory listing for the reaper ([#2938](https://github.com/The-Vibe-Company/armada/issues/2938)) ([ab95e24](https://github.com/The-Vibe-Company/armada/commit/ab95e2421e5d6954f4864f4296dcd9004599be24))
* **runtime:** allow pinned stdio MCP servers on the runtime path ([#2905](https://github.com/The-Vibe-Company/armada/issues/2905)) ([a978042](https://github.com/The-Vibe-Company/armada/commit/a97804288fae7c8679771e41f21880aeda9d63a3))
* **runtime:** allow pinned stdio MCP servers on the runtime path ([#2949](https://github.com/The-Vibe-Company/armada/issues/2949)) ([ed2e437](https://github.com/The-Vibe-Company/armada/commit/ed2e437822c0dc582a0b0f3fed2c31f28a87d06a))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#2908](https://github.com/The-Vibe-Company/armada/issues/2908)) ([e25fe10](https://github.com/The-Vibe-Company/armada/commit/e25fe108e14ac53964a10174d9fc4d6c8b1cb0d7))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#2924](https://github.com/The-Vibe-Company/armada/issues/2924)) ([e590a96](https://github.com/The-Vibe-Company/armada/commit/e590a9641d9a1f5eb82337b5118f8122c93901c5))
* **runtime:** deliver raw application secrets through the runtime on Modal ([#2943](https://github.com/The-Vibe-Company/armada/issues/2943)) ([d8a9b04](https://github.com/The-Vibe-Company/armada/commit/d8a9b043c5b4b4345a5123e272b44f31fd5301ac))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#2902](https://github.com/The-Vibe-Company/armada/issues/2902)) ([defe896](https://github.com/The-Vibe-Company/armada/commit/defe896d01a48d399e3fc4afa975004366ac3b10))
* **runtime:** refuse an older runtime protocol and re-bootstrap on resume ([#2950](https://github.com/The-Vibe-Company/armada/issues/2950)) ([be59f9f](https://github.com/The-Vibe-Company/armada/commit/be59f9f6bc9163d2d6457ee023425250c01e6414))
* **server:** provider inventory reaper ([#2872](https://github.com/The-Vibe-Company/armada/issues/2872)) ([b684c89](https://github.com/The-Vibe-Company/armada/commit/b684c894f26d14cca2cbd7a67f1b6582bd26e8c6))
* **server:** provider inventory reaper ([#2936](https://github.com/The-Vibe-Company/armada/issues/2936)) ([3521cdc](https://github.com/The-Vibe-Company/armada/commit/3521cdc91a1a2abf5cb8c3421fd7050f30667465))
* **server:** provider inventory reaper ([#2946](https://github.com/The-Vibe-Company/armada/issues/2946)) ([8f097ba](https://github.com/The-Vibe-Company/armada/commit/8f097baff2eec5f4da83918a41b6443062d00561))
* **server:** provider inventory reaper ([#2953](https://github.com/The-Vibe-Company/armada/issues/2953)) ([6dbe821](https://github.com/The-Vibe-Company/armada/commit/6dbe821f375879c2a2e367cf53be783027214e65))


### Bug Fixes

* **outputs:** name the cause of collector_failed on running Modal sandboxes ([#2895](https://github.com/The-Vibe-Company/armada/issues/2895)) ([c3fcd77](https://github.com/The-Vibe-Company/armada/commit/c3fcd776f458bbb286d561c3248a742ad8744658))
* **provider-modal:** create is idempotent on the sandbox id (salvaged from [#2684](https://github.com/The-Vibe-Company/armada/issues/2684)) ([#2952](https://github.com/The-Vibe-Company/armada/issues/2952)) ([161ad10](https://github.com/The-Vibe-Company/armada/commit/161ad10c7a0549c2aaa1908702ae195cf64a762c))
* **runtime:** recover an unenrolled Boat resume ([#2919](https://github.com/The-Vibe-Company/armada/issues/2919)) ([7ddb709](https://github.com/The-Vibe-Company/armada/commit/7ddb7098ee8b886e4b70afbdc7a63e8f8e3bd9c4))


### Performance Improvements

* **launch:** attribute every second of a Modal launch ([#2877](https://github.com/The-Vibe-Company/armada/issues/2877)) ([af3427a](https://github.com/The-Vibe-Company/armada/commit/af3427ae0c251067ff1ff54cdf4e7da85de1acce))
* **runtime:** flush runtime events on write with 50 ms coalescing ([#2863](https://github.com/The-Vibe-Company/armada/issues/2863)) ([0a19647](https://github.com/The-Vibe-Company/armada/commit/0a196473cb8cedfb8565f02bbf60dfcb6fe736ea))
* **server:** in-process wakes for runtime and Docker host long polls ([#2903](https://github.com/The-Vibe-Company/armada/issues/2903)) ([e78ccca](https://github.com/The-Vibe-Company/armada/commit/e78cccadb54078597195abd0739a01582c275d3a))
* **server:** in-process wakes for the runtime socket pump and the command reply wait ([#2874](https://github.com/The-Vibe-Company/armada/issues/2874)) ([9217e27](https://github.com/The-Vibe-Company/armada/commit/9217e2776649ed7c2df88d9a53dee5b27321c7ba))


### Code Refactoring

* **api:** delete the -v1 launch routes and their version keys ([#2865](https://github.com/The-Vibe-Company/armada/issues/2865)) ([842d9db](https://github.com/The-Vibe-Company/armada/commit/842d9dbfd2cf171e70421929737bcd9c54eb7ba0))
* **api:** one launch schema in @armada/core/contract ([#2912](https://github.com/The-Vibe-Company/armada/issues/2912)) ([dc473b6](https://github.com/The-Vibe-Company/armada/commit/dc473b6a94379521cbafe75781df99a683faca5a))
* **cli:** delete dead snapshot-maintenance commands and launch size-policy flags ([#2900](https://github.com/The-Vibe-Company/armada/issues/2900)) ([00c099c](https://github.com/The-Vibe-Company/armada/commit/00c099c14a6f64ec4812023901de91af15dda4f0))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2899](https://github.com/The-Vibe-Company/armada/issues/2899)) ([fb45a1b](https://github.com/The-Vibe-Company/armada/commit/fb45a1bf1eeb2565a34642a2b875fa96cbbc6ee1))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2939](https://github.com/The-Vibe-Company/armada/issues/2939)) ([a7f2d85](https://github.com/The-Vibe-Company/armada/commit/a7f2d85718e22e41f3b8244714c08519ceaf11e9))
* **mcp:** remove checkpoint, sized launch, receipt, advice, recovery and delete tools from MCP ([#2948](https://github.com/The-Vibe-Company/armada/issues/2948)) ([279ac41](https://github.com/The-Vibe-Company/armada/commit/279ac41cbb1f133e8049fa1c4fa358e560d4d3b8))
* **mcp:** remove golden, template, variable, secret and skill-default tools from MCP ([#2862](https://github.com/The-Vibe-Company/armada/issues/2862)) ([d1b466e](https://github.com/The-Vibe-Company/armada/commit/d1b466e6b33455364e082d87f789e158827b36ca))
* **mcp:** remove golden, template, variable, secret and skill-default tools from MCP ([#2897](https://github.com/The-Vibe-Company/armada/issues/2897)) ([c274df3](https://github.com/The-Vibe-Company/armada/commit/c274df3614e4873d4232b68fc5d356b5795dfddc))
* **mcp:** remove golden, template, variable, secret and skill-default tools from MCP ([#2929](https://github.com/The-Vibe-Company/armada/issues/2929)) ([b82d6a0](https://github.com/The-Vibe-Company/armada/commit/b82d6a09b29477b47c59276204edbe74eecc6d09))
* **mcp:** remove golden, template, variable, secret and skill-default tools from MCP ([#2932](https://github.com/The-Vibe-Company/armada/issues/2932)) ([0d014d4](https://github.com/The-Vibe-Company/armada/commit/0d014d452de6518f1506fd083a70bed21b3093a2))

## [2.57.2](https://github.com/The-Vibe-Company/armada/compare/v2.57.1...v2.57.2) (2026-11-18)


### Bug Fixes

* **dev:** isolate dashboard journey fixture servers ([#2700](https://github.com/The-Vibe-Company/armada/issues/2700)) ([9e7629f](https://github.com/The-Vibe-Company/armada/commit/9e7629fbc9235d365fc2aa5ada5dd459bab7b3c2))
* **mcp:** validate log pagination before provider routing ([#2701](https://github.com/The-Vibe-Company/armada/issues/2701)) ([b11c2b6](https://github.com/The-Vibe-Company/armada/commit/b11c2b62820a255f320b971384349e33d1f745b1))
* **outputs:** stop retrying unavailable retained captures ([#2704](https://github.com/The-Vibe-Company/armada/issues/2704)) ([5bfcac5](https://github.com/The-Vibe-Company/armada/commit/5bfcac5ed4497f278a9e394ff212e2182bf9dadc))

## [2.57.1](https://github.com/The-Vibe-Company/armada/compare/v2.57.0...v2.57.1) (2026-11-18)


### Bug Fixes

* **release:** check SDK launch receipts before npm publish ([#2698](https://github.com/The-Vibe-Company/armada/issues/2698)) ([95ea5a5](https://github.com/The-Vibe-Company/armada/commit/95ea5a5558f236f66d2ed146c973526eee9262b7))
* **smoke:** correlate failed sandbox launch responses ([#2696](https://github.com/The-Vibe-Company/armada/issues/2696)) ([b43df04](https://github.com/The-Vibe-Company/armada/commit/b43df042cf0fd55f09c5753b4ea43aa03cfbf31c))

## [2.57.0](https://github.com/The-Vibe-Company/armada/compare/v2.56.0...v2.57.0) (2026-11-18)


### Features

* **api:** launch pinned Modal templates on the canonical route ([#2693](https://github.com/The-Vibe-Company/armada/issues/2693)) ([c9b2573](https://github.com/The-Vibe-Company/armada/commit/c9b2573d0d74d852dbefab5331f2e9acd9b932b1))
* **api:** unify the canonical sandbox launch contract ([#2679](https://github.com/The-Vibe-Company/armada/issues/2679)) ([7a55ae9](https://github.com/The-Vibe-Company/armada/commit/7a55ae9ae5cd9152b5dc49388bafe55ba44a2dce))
* **db:** add durable provider launch request storage ([#2678](https://github.com/The-Vibe-Company/armada/issues/2678)) ([2b66a58](https://github.com/The-Vibe-Company/armada/commit/2b66a58be3e70657b7eb49e56182d36265a2972b))
* **launch:** align Docker launch correlation and CLI selection ([#2682](https://github.com/The-Vibe-Company/armada/issues/2682)) ([6c0fc49](https://github.com/The-Vibe-Company/armada/commit/6c0fc4906ea477507cc46d09c85531c99e12d0a5))
* **launch:** complete per-activation launch timing ([#2692](https://github.com/The-Vibe-Company/armada/issues/2692)) ([9423216](https://github.com/The-Vibe-Company/armada/commit/9423216c3ff5935ecd3f208f5c420f22697df776))
* **outputs:** collect verified retained Boat outputs ([#2677](https://github.com/The-Vibe-Company/armada/issues/2677)) ([691385c](https://github.com/The-Vibe-Company/armada/commit/691385c875f511fc529a8ab6f9cd216ada1454e3))
* **outputs:** recover deliverables after Docker host expiry ([#2685](https://github.com/The-Vibe-Company/armada/issues/2685)) ([e6e6755](https://github.com/The-Vibe-Company/armada/commit/e6e675568c022f2ac46ed5e43d173fcfd451d806))


### Bug Fixes

* **errors:** preserve refusals and guide recovery across clients ([#2694](https://github.com/The-Vibe-Company/armada/issues/2694)) ([5fcd09d](https://github.com/The-Vibe-Company/armada/commit/5fcd09d98eb5fe6da95082e5f64a12957a6d90d6))
* **smoke:** route pinned Modal template launches correctly ([#2691](https://github.com/The-Vibe-Company/armada/issues/2691)) ([9240152](https://github.com/The-Vibe-Company/armada/commit/9240152252de20b2d8310c32d1c276a030a0357c))
* **test:** replace flaky checkout and checkpoint replays ([#2688](https://github.com/The-Vibe-Company/armada/issues/2688)) ([49541c6](https://github.com/The-Vibe-Company/armada/commit/49541c64b463edbebaece507a26041937b50bdaf))

## [2.56.0](https://github.com/The-Vibe-Company/armada/compare/v2.55.0...v2.56.0) (2026-11-18)


### Features

* **api:** accept explicit runtime launches on the canonical route ([#2673](https://github.com/The-Vibe-Company/armada/issues/2673)) ([fff817c](https://github.com/The-Vibe-Company/armada/commit/fff817c2244c1a8fd89f4ef85d3985a3ee332066))
* **docker-host:** report daemon version skew ([#2650](https://github.com/The-Vibe-Company/armada/issues/2650)) ([b1d5700](https://github.com/The-Vibe-Company/armada/commit/b1d570059833eee91d56aa008911a0db878ea609))
* **lifecycle:** journal Modal and Boat sandbox transitions ([#2651](https://github.com/The-Vibe-Company/armada/issues/2651)) ([66a7006](https://github.com/The-Vibe-Company/armada/commit/66a7006a5a14daa54a2f3bf8460cb2360c0ff41b))
* **observability:** retain correlated sandbox failure diagnostics ([#2668](https://github.com/The-Vibe-Company/armada/issues/2668)) ([4c78a45](https://github.com/The-Vibe-Company/armada/commit/4c78a45da09efd9810e1f2a22b817d6ce1bf4a83))
* **outputs:** collect and stream document-sized sandbox files ([#2656](https://github.com/The-Vibe-Company/armada/issues/2656)) ([fbc69d7](https://github.com/The-Vibe-Company/armada/commit/fbc69d7dbca26d78033fd0086fa76f0a541c6fe9))


### Bug Fixes

* **langfuse:** export a separate trace for each turn ([#2663](https://github.com/The-Vibe-Company/armada/issues/2663)) ([97d722a](https://github.com/The-Vibe-Company/armada/commit/97d722aaeda2b81942c20d4717eb92f181fb8c40))
* **langfuse:** preserve native steer exports across downtime ([#2661](https://github.com/The-Vibe-Company/armada/issues/2661)) ([0f10ea1](https://github.com/The-Vibe-Company/armada/commit/0f10ea10d8d0e46823e538f5c3d711482b89f3ca))
* **outputs:** isolate stalled collection by provider ([#2664](https://github.com/The-Vibe-Company/armada/issues/2664)) ([fac767a](https://github.com/The-Vibe-Company/armada/commit/fac767ac847ff221d15b248595e151aab3bb2f4f))
* **outputs:** share Bun descriptor capability checks ([#2662](https://github.com/The-Vibe-Company/armada/issues/2662)) ([5aa1959](https://github.com/The-Vibe-Company/armada/commit/5aa1959d2bdaa926ccb0e8ee534d1912b4ac4945))
* **smoke:** diagnose invalid resume wait responses ([#2649](https://github.com/The-Vibe-Company/armada/issues/2649)) ([542c167](https://github.com/The-Vibe-Company/armada/commit/542c1672585b9ac21dbd573ddbbd15590399bcc8))
* **snapshots:** resolve GitHub defaults and explain outdated Docker hosts ([#2665](https://github.com/The-Vibe-Company/armada/issues/2665)) ([07a85ca](https://github.com/The-Vibe-Company/armada/commit/07a85cad4f484ad65310943289c90b2edae766a4))


### Performance Improvements

* **ci:** remove the duplicate staging smoke push trigger ([#2672](https://github.com/The-Vibe-Company/armada/issues/2672)) ([e92fe22](https://github.com/The-Vibe-Company/armada/commit/e92fe22f9b3ef8d4b3e51e79b7a9b62783410822))

## [2.55.0](https://github.com/The-Vibe-Company/armada/compare/v2.54.0...v2.55.0) (2026-11-18)


### Features

* **api:** add TypeScript SDK and generated OpenAPI description ([#2592](https://github.com/The-Vibe-Company/armada/issues/2592)) ([93b5025](https://github.com/The-Vibe-Company/armada/commit/93b5025a75dfbaf573fe649e173b1799daaa1e9c))
* **dashboard:** add organization Langfuse settings ([#2648](https://github.com/The-Vibe-Company/armada/issues/2648)) ([f93b732](https://github.com/The-Vibe-Company/armada/commit/f93b732d6bb0c0da4ef91a66e31f93e933b45fdc))
* **sandbox:** track pull requests and stop merged idle work ([#2618](https://github.com/The-Vibe-Company/armada/issues/2618)) ([8e94667](https://github.com/The-Vibe-Company/armada/commit/8e946673d58c8f6ac3bd12c23f9698461dfc1eeb))
* **server:** add Langfuse settings API for [#2614](https://github.com/The-Vibe-Company/armada/issues/2614) ([#2645](https://github.com/The-Vibe-Company/armada/issues/2645)) ([7551bdc](https://github.com/The-Vibe-Company/armada/commit/7551bdcaef96065ee10a5c0a199af77ce03a6e69))
* **snapshots:** verify and record the developer baseline ([#2641](https://github.com/The-Vibe-Company/armada/issues/2641)) ([5ab3844](https://github.com/The-Vibe-Company/armada/commit/5ab384467ddc9f32bb98a63c830bdcdf0fce06d0))


### Bug Fixes

* **release:** restore smoke receipts during publishing reruns ([#2646](https://github.com/The-Vibe-Company/armada/issues/2646)) ([cd83ad9](https://github.com/The-Vibe-Company/armada/commit/cd83ad90f770342c6ec9a2b105903c9a39aa3f72))
* **snapshots:** restore Modal golden builder provisioning ([#2644](https://github.com/The-Vibe-Company/armada/issues/2644)) ([67fb87d](https://github.com/The-Vibe-Company/armada/commit/67fb87d983743fe4ad5eb1e10e7648a2c7567441))

## [2.54.0](https://github.com/The-Vibe-Company/armada/compare/v2.53.0...v2.54.0) (2026-11-18)


### Features

* **observability:** correlate HTTP requests and provider calls ([#2627](https://github.com/The-Vibe-Company/armada/issues/2627)) ([05aadf6](https://github.com/The-Vibe-Company/armada/commit/05aadf64e7e4200178ce042f3b4fc3990867a04c))


### Bug Fixes

* **docker:** retain a merge base in repository checkouts ([#2640](https://github.com/The-Vibe-Company/armada/issues/2640)) ([352b3cb](https://github.com/The-Vibe-Company/armada/commit/352b3cb3ac59e878d6b00009a0178e2c39b3dc59))
* **langfuse:** export terminal turns across sandbox paths ([#2621](https://github.com/The-Vibe-Company/armada/issues/2621)) ([c981204](https://github.com/The-Vibe-Company/armada/commit/c9812046e2bc1c5f53a9b91d8bb8d0b5586c7e59))
* **outputs:** collect Boat and Modal sandbox files without Python ([#2635](https://github.com/The-Vibe-Company/armada/issues/2635)) ([c4fdfa5](https://github.com/The-Vibe-Company/armada/commit/c4fdfa5c1abf2071822b202df0ffb81755b5230b))

## [2.53.0](https://github.com/The-Vibe-Company/armada/compare/v2.52.1...v2.53.0) (2026-11-18)


### Features

* **api:** list and download sandbox outputs ([#2591](https://github.com/The-Vibe-Company/armada/issues/2591)) ([6601625](https://github.com/The-Vibe-Company/armada/commit/6601625db9a99820b5605a18e1de18ad961b56da))


### Bug Fixes

* **modal:** confirm build artifact collection and claim image deletion exclusively ([#2620](https://github.com/The-Vibe-Company/armada/issues/2620)) ([bb88f5f](https://github.com/The-Vibe-Company/armada/commit/bb88f5f7dbf000f989067961cf0702b5f554858e))
* **outputs:** use the sandbox user's home on all providers ([#2630](https://github.com/The-Vibe-Company/armada/issues/2630)) ([7fffb9a](https://github.com/The-Vibe-Company/armada/commit/7fffb9a73ea4158513873f43eca18009bead3d63))
* **test:** remove flaky native process startup from unit checks ([#2625](https://github.com/The-Vibe-Company/armada/issues/2625)) ([523be6d](https://github.com/The-Vibe-Company/armada/commit/523be6dfe490d8d131cb51f354eb4fb3202e934d))


### Performance Improvements

* **release:** shorten the publishing release ([#2616](https://github.com/The-Vibe-Company/armada/issues/2616)) ([6ff291a](https://github.com/The-Vibe-Company/armada/commit/6ff291a1a63b538456401d456c58fb6d14102f86))

## [2.52.1](https://github.com/The-Vibe-Company/armada/compare/v2.52.0...v2.52.1) (2026-11-18)


### Bug Fixes

* **ci:** reject rounded migration versions and stabilize routine tests ([#2608](https://github.com/The-Vibe-Company/armada/issues/2608)) ([edec227](https://github.com/The-Vibe-Company/armada/commit/edec227fc067ae4d47baf18c601637dc239290f5))
* **sandbox:** reuse confirmed Modal stop during deletion ([#2610](https://github.com/The-Vibe-Company/armada/issues/2610)) ([5ebeb91](https://github.com/The-Vibe-Company/armada/commit/5ebeb9101ae2bb8f2886573d65436f15122f8e08))


### Performance Improvements

* **smoke:** run the independent post-deploy smoke lanes concurrently ([#2611](https://github.com/The-Vibe-Company/armada/issues/2611)) ([a08022c](https://github.com/The-Vibe-Company/armada/commit/a08022c6970f77aec91345e492af4af59401e76d))

## [2.52.0](https://github.com/The-Vibe-Company/armada/compare/v2.51.0...v2.52.0) (2026-11-17)


### Features

* **api:** idempotency key and external reference on launch ([#2574](https://github.com/The-Vibe-Company/armada/issues/2574)) ([932a1e5](https://github.com/The-Vibe-Company/armada/commit/932a1e559a6c022a0d6b846039720b055e585448))
* **api:** signed outbound webhooks for sandbox events ([#2583](https://github.com/The-Vibe-Company/armada/issues/2583)) ([7b52a9e](https://github.com/The-Vibe-Company/armada/commit/7b52a9e27f573a8eef46c04ca22372961fa5df54))
* **api:** stream sandbox events with scoped viewer tokens ([#2590](https://github.com/The-Vibe-Company/armada/issues/2590)) ([2e3aa3b](https://github.com/The-Vibe-Company/armada/commit/2e3aa3bb80ccccec0c6abc529f381a1e821d0627))
* **launch:** record and show launch time per stage ([#2575](https://github.com/The-Vibe-Company/armada/issues/2575)) ([df214ff](https://github.com/The-Vibe-Company/armada/commit/df214ff23e89384c5c27c13f1f632d67f4153119))
* **models:** add GPT-6.2 Sol and Astra to Codex catalog ([#2588](https://github.com/The-Vibe-Company/armada/issues/2588)) ([6b6bab4](https://github.com/The-Vibe-Company/armada/commit/6b6bab4d81a3fef0855292d057af46eea2767283))
* **observability:** export sandbox traces to Langfuse ([#2584](https://github.com/The-Vibe-Company/armada/issues/2584)) ([6bbf3b4](https://github.com/The-Vibe-Company/armada/commit/6bbf3b46e08f7f172967c54506926a24f6dbe845))


### Bug Fixes

* **modal:** return definite admission refusal for overlapping launches ([#2585](https://github.com/The-Vibe-Company/armada/issues/2585)) ([25cf5e7](https://github.com/The-Vibe-Company/armada/commit/25cf5e758f30f9ceb3f4ccec89a5c5ef6ed4cd12))
* **runtime:** give every Modal harness the launch Git credential helper ([#2579](https://github.com/The-Vibe-Company/armada/issues/2579)) ([90f1e27](https://github.com/The-Vibe-Company/armada/commit/90f1e27e9f1e52a7849bbc9db22ec7dfd1b4eecb))
* **runtime:** preserve concurrent artifact preparations ([#2558](https://github.com/The-Vibe-Company/armada/issues/2558)) ([86350bc](https://github.com/The-Vibe-Company/armada/commit/86350bc22a99d0f9dcf463684f23c16f33cb11cc))
* **runtime:** preserve prompt evidence and distinguish refusals and stops ([#2553](https://github.com/The-Vibe-Company/armada/issues/2553)) ([4faee1e](https://github.com/The-Vibe-Company/armada/commit/4faee1e1c8b651760d6b03f68ccac269eac77625))
* **server:** recover native dispatch failures and preserve status errors ([#2554](https://github.com/The-Vibe-Company/armada/issues/2554)) ([dc98236](https://github.com/The-Vibe-Company/armada/commit/dc982368b53c0c4187ee35992c0ec829f25c7d64))


### Performance Improvements

* **docker-host:** hold host polls, drain ready jobs and run sandboxes concurrently ([#2581](https://github.com/The-Vibe-Company/armada/issues/2581)) ([1cacec0](https://github.com/The-Vibe-Company/armada/commit/1cacec01e99e30befb8a8dc4c26b4186cf210b6e))
* **modal:** expose launch allocation and bootstrap timings ([#2589](https://github.com/The-Vibe-Company/armada/issues/2589)) ([46785f8](https://github.com/The-Vibe-Company/armada/commit/46785f8a00a728c1b17f55662d052d3bed3591b8))
* **runtime:** share a verified harness archive cache per Docker host ([#2580](https://github.com/The-Vibe-Company/armada/issues/2580)) ([a617ada](https://github.com/The-Vibe-Company/armada/commit/a617ada08df4e2c2682f64d1fd4b73d3c67d00bd))

## [2.51.0](https://github.com/The-Vibe-Company/armada/compare/v2.50.0...v2.51.0) (2026-11-17)


### Features

* **docker-host:** reclaim stopped workspaces under disk pressure ([#2550](https://github.com/The-Vibe-Company/armada/issues/2550)) ([6b726e3](https://github.com/The-Vibe-Company/armada/commit/6b726e31f7a71d66f03fa2c456015538fd60dd57))


### Bug Fixes

* **dashboard:** keep Large sandbox journey deadlines valid ([#2556](https://github.com/The-Vibe-Company/armada/issues/2556)) ([b88305b](https://github.com/The-Vibe-Company/armada/commit/b88305b446e330ce280680662a8ce4e251d6b71f))
* **docker-host:** retention deletion must not destroy a sandbox with a queued resume ([#2534](https://github.com/The-Vibe-Company/armada/issues/2534)) ([59a5afb](https://github.com/The-Vibe-Company/armada/commit/59a5afbd316920d274dc072d91b26cf0f77e191b))
* **templates:** preserve launch refusal diagnostics across clients ([#2549](https://github.com/The-Vibe-Company/armada/issues/2549)) ([1d78639](https://github.com/The-Vibe-Company/armada/commit/1d786393651d91f578a1042155b04b54138596e1))


### Performance Improvements

* **server:** make retained thread polls incremental ([#2546](https://github.com/The-Vibe-Company/armada/issues/2546)) ([d241774](https://github.com/The-Vibe-Company/armada/commit/d24177476e28ee1c104200ebb66a6aff47348d7a))

## [2.50.0](https://github.com/The-Vibe-Company/armada/compare/v2.49.6...v2.50.0) (2026-11-17)


### Features

* **dashboard:** align launch, routines and settings with prototype ([#2515](https://github.com/The-Vibe-Company/armada/issues/2515)) ([226a83e](https://github.com/The-Vibe-Company/armada/commit/226a83e49146cc017db2d8a26a9b85033b17157b))
* **dashboard:** align Machines catalog with prototype ([#2507](https://github.com/The-Vibe-Company/armada/issues/2507)) ([6ef1127](https://github.com/The-Vibe-Company/armada/commit/6ef1127d42059bedabcc0c83ab1ecdc7b69e639a))
* **dashboard:** match Models, Tools, Skills and Variables redesign ([#2510](https://github.com/The-Vibe-Company/armada/issues/2510)) ([cf68be3](https://github.com/The-Vibe-Company/armada/commit/cf68be3308872ade892d825da8e26d6c586b778c))
* **dashboard:** redesign catalog cards and detail drawers ([#2496](https://github.com/The-Vibe-Company/armada/issues/2496)) ([b2babc4](https://github.com/The-Vibe-Company/armada/commit/b2babc41948f9a25b5b2d850c9356e0867e3e693))
* **dashboard:** redesign launch composer and machine size selection ([#2502](https://github.com/The-Vibe-Company/armada/issues/2502)) ([ed74ec3](https://github.com/The-Vibe-Company/armada/commit/ed74ec38d49880845441badf2189eb32a603f8b8))
* **dashboard:** redesign routines organization and sign-in ([#2503](https://github.com/The-Vibe-Company/armada/issues/2503)) ([c6c5eed](https://github.com/The-Vibe-Company/armada/commit/c6c5eed130abf13ec7816d5310bfd2d513a4c775))
* **dashboard:** redesign sandbox thread, composer and details ([#2497](https://github.com/The-Vibe-Company/armada/issues/2497)) ([1c11292](https://github.com/The-Vibe-Company/armada/commit/1c112923f99ec52865faeabc0217597a68550b4f))
* **dashboard:** redesign Sandboxes list ([#2498](https://github.com/The-Vibe-Company/armada/issues/2498)) ([0358199](https://github.com/The-Vibe-Company/armada/commit/0358199ed3e980c8431f4214cb84a39df036a3f5))
* **dashboard:** redesign visual system and application shell ([#2495](https://github.com/The-Vibe-Company/armada/issues/2495)) ([319e66c](https://github.com/The-Vibe-Company/armada/commit/319e66c887453608309c17b91aaadf6442289fe1))
* **dashboard:** refine shell and sandbox list fidelity ([#2516](https://github.com/The-Vibe-Company/armada/issues/2516)) ([d769f73](https://github.com/The-Vibe-Company/armada/commit/d769f731ab6138b3857a190517fab1789505d625))
* **dashboard:** reproduce snapshot and template catalog layouts ([#2505](https://github.com/The-Vibe-Company/armada/issues/2505)) ([44981d2](https://github.com/The-Vibe-Company/armada/commit/44981d2ad8a7701dd690a5783f0909eed9ea03d9))


### Bug Fixes

* **dashboard:** address desktop fidelity audit differences ([#2523](https://github.com/The-Vibe-Company/armada/issues/2523)) ([147a23d](https://github.com/The-Vibe-Company/armada/commit/147a23d69adcec0107e38ffbe7e98d7d492e7c4c))
* **dashboard:** align sandbox thread header and details with prototype ([#2514](https://github.com/The-Vibe-Company/armada/issues/2514)) ([cc114a4](https://github.com/The-Vibe-Company/armada/commit/cc114a45fe7769e754687fb4e3c7b399547fbabe))
* **dashboard:** bound catalog chips so long names stay inside their cards ([#2524](https://github.com/The-Vibe-Company/armada/issues/2524)) ([486816a](https://github.com/The-Vibe-Company/armada/commit/486816aaaf9db49e1519981491c7498a08a67c38))
* **dashboard:** expose thread pickers and fit phone details ([#2517](https://github.com/The-Vibe-Company/armada/issues/2517)) ([325fd50](https://github.com/The-Vibe-Company/armada/commit/325fd5040b5b13dc943c153a41e84c69044b3c67))
* **dashboard:** keep provider actions visible and deduplicate tool metadata ([#2484](https://github.com/The-Vibe-Company/armada/issues/2484)) ([66013c0](https://github.com/The-Vibe-Company/armada/commit/66013c06ceb29e6265eb2384c4409b30a4546bed))
* **dashboard:** restore tester-army journeys and Variables actions after the redesign ([#2529](https://github.com/The-Vibe-Company/armada/issues/2529)) ([62b8db7](https://github.com/The-Vibe-Company/armada/commit/62b8db7a1511111fe19afb6b027bac69af874106))
* **docker-host:** expose outdated daemons and disk exhaustion ([#2541](https://github.com/The-Vibe-Company/armada/issues/2541)) ([e258602](https://github.com/The-Vibe-Company/armada/commit/e258602af235e06b050ca9ee606e19e6e7724d9b))
* **docker-host:** show a draining host as draining and refuse it with its own reason ([#2532](https://github.com/The-Vibe-Company/armada/issues/2532)) ([67dbe50](https://github.com/The-Vibe-Company/armada/commit/67dbe509eb72a5bc005c2e62cf3bd1c836f48c2a))
* **ios:** align sandbox recovery and preservation guidance ([#2508](https://github.com/The-Vibe-Company/armada/issues/2508)) ([85a245e](https://github.com/The-Vibe-Company/armada/commit/85a245e2530156b384d165960b7694b51124e8ba))
* **ios:** intercept transport tests on the session and bound their waits ([#2538](https://github.com/The-Vibe-Company/armada/issues/2538)) ([d31a147](https://github.com/The-Vibe-Company/armada/commit/d31a14794e91a46a0b5f4138ee3f22572e106f40))
* **release:** admit ordinary staging despite stale queued runs ([#2513](https://github.com/The-Vibe-Company/armada/issues/2513)) ([f6d792c](https://github.com/The-Vibe-Company/armada/commit/f6d792c980b7218f202f441e1aa39d1bcc456b70))
* **release:** defer ordinary staging through publishing releases ([#2470](https://github.com/The-Vibe-Company/armada/issues/2470)) ([39f7d4c](https://github.com/The-Vibe-Company/armada/commit/39f7d4c9b412988ba555aab8d91f48bc528fee68))
* **runtime:** name a turn cut by the model output limit ([#2535](https://github.com/The-Vibe-Company/armada/issues/2535)) ([1461cdf](https://github.com/The-Vibe-Company/armada/commit/1461cdf663f16ef386239e5ffee7f06508d40a85))
* **server:** bound Docker status journal observations ([#2542](https://github.com/The-Vibe-Company/armada/issues/2542)) ([a038738](https://github.com/The-Vibe-Company/armada/commit/a0387383516a411d1657121328f20e714819a524))
* **server:** revoking a Docker host must retire queued startup work and release capacity ([#2530](https://github.com/The-Vibe-Company/armada/issues/2530)) ([fcb2ddc](https://github.com/The-Vibe-Company/armada/commit/fcb2ddc1775b66ca179ab7d428da5bea7039c1c2))


### Performance Improvements

* **docker-host:** reduce sandbox thread read amplification ([#2544](https://github.com/The-Vibe-Company/armada/issues/2544)) ([87400a9](https://github.com/The-Vibe-Company/armada/commit/87400a937a7b802fea59a6df41346aed4cbb78b1))

## [2.49.6](https://github.com/The-Vibe-Company/armada/compare/v2.49.5...v2.49.6) (2026-11-16)


### Bug Fixes

* **errors:** preserve runtime and email sign-in diagnoses ([#2479](https://github.com/The-Vibe-Company/armada/issues/2479)) ([42632f7](https://github.com/The-Vibe-Company/armada/commit/42632f712a1f639fa07ed90202cec2f6fba8defb))
* **server:** settle managed child stops after physical closure ([#2481](https://github.com/The-Vibe-Company/armada/issues/2481)) ([1884cc0](https://github.com/The-Vibe-Company/armada/commit/1884cc04ade339c4c7745f5c3b3127dffc8df41e))

## [2.49.5](https://github.com/The-Vibe-Company/armada/compare/v2.49.4...v2.49.5) (2026-11-16)


### Bug Fixes

* **agent-runtime:** drain shutdown callbacks before releasing journal ([#2475](https://github.com/The-Vibe-Company/armada/issues/2475)) ([02f9958](https://github.com/The-Vibe-Company/armada/commit/02f9958f7a338657624c076480a52e6b3d18d704))
* **cli:** unify discovery and actionable error guidance ([#2460](https://github.com/The-Vibe-Company/armada/issues/2460)) ([1d5e033](https://github.com/The-Vibe-Company/armada/commit/1d5e03305e4cc3ae67b1ce5492277a54f71b9d0f))
* **control:** align Docker idle wake admission and recovery guidance ([#2471](https://github.com/The-Vibe-Company/armada/issues/2471)) ([5adf01b](https://github.com/The-Vibe-Company/armada/commit/5adf01b5ab33db766bdf2fe874a8410d6692c091))
* **core:** keep launch audit diagnostics off stdout ([#2474](https://github.com/The-Vibe-Company/armada/issues/2474)) ([16937c9](https://github.com/The-Vibe-Company/armada/commit/16937c9b196738949433f420b33e775cf422403e))
* **dashboard:** rebalance shared resource rows and snapshot actions ([#2476](https://github.com/The-Vibe-Company/armada/issues/2476)) ([f635256](https://github.com/The-Vibe-Company/armada/commit/f63525651218be3676fceaf861fcdb3bc701a2b5))
* **errors:** preserve safe refusal and service failure diagnoses ([#2461](https://github.com/The-Vibe-Company/armada/issues/2461)) ([22d8e66](https://github.com/The-Vibe-Company/armada/commit/22d8e66e456ac113c2d959d9f250a13f06e3eee4))
* **server:** fence unsolicited dispatches while preserving owner resumes ([#2468](https://github.com/The-Vibe-Company/armada/issues/2468)) ([c991bec](https://github.com/The-Vibe-Company/armada/commit/c991becff1598df0bba1c87171cfa1e74b4a20c1))

## [2.49.4](https://github.com/The-Vibe-Company/armada/compare/v2.49.3...v2.49.4) (2026-11-16)


### Bug Fixes

* **control:** resume preserved stopped cloud sandboxes on send ([#2469](https://github.com/The-Vibe-Company/armada/issues/2469)) ([e1a3e69](https://github.com/The-Vibe-Company/armada/commit/e1a3e69b2ba4ac3820853857c0126614981b5053))
* **github:** propagate managed authority lookup failures ([#2462](https://github.com/The-Vibe-Company/armada/issues/2462)) ([f9947c5](https://github.com/The-Vibe-Company/armada/commit/f9947c59df5b1120968fa48fab919816295dd627))
* **launch:** preserve definitive refusal causes across clients ([#2454](https://github.com/The-Vibe-Company/armada/issues/2454)) ([45ceace](https://github.com/The-Vibe-Company/armada/commit/45ceacef9f80f46b19f5780b62605972c2947568))
* **runtime:** preserve public sandbox and prompt failure diagnoses ([#2463](https://github.com/The-Vibe-Company/armada/issues/2463)) ([fc24f96](https://github.com/The-Vibe-Company/armada/commit/fc24f96fa9829de3d8cbe1a869dc669f253911d7))

## [2.49.3](https://github.com/The-Vibe-Company/armada/compare/v2.49.2...v2.49.3) (2026-11-16)


### Bug Fixes

* **auth:** restore login through the default dashboard origin ([#2457](https://github.com/The-Vibe-Company/armada/issues/2457)) ([f382f6b](https://github.com/The-Vibe-Company/armada/commit/f382f6bc2e4ba8fd611e1ad06bb28bf788f510a2))
* **test:** restore bigint release contract admission precondition ([#2458](https://github.com/The-Vibe-Company/armada/issues/2458)) ([9cec4e5](https://github.com/The-Vibe-Company/armada/commit/9cec4e5360907f24cd2cbe30ec1e10997c97e45b))

## [2.49.2](https://github.com/The-Vibe-Company/armada/compare/v2.49.1...v2.49.2) (2026-11-16)


### Bug Fixes

* **accounts:** count historical turns under their effective model ([#2437](https://github.com/The-Vibe-Company/armada/issues/2437)) ([734f01d](https://github.com/The-Vibe-Company/armada/commit/734f01db6299a13bbb91ada39cc06f9cab807ab7))
* **control:** refuse terminal sandbox operations before admission ([#2449](https://github.com/The-Vibe-Company/armada/issues/2449)) ([fa35613](https://github.com/The-Vibe-Company/armada/commit/fa35613cb3e10e3f7beb3aa923587e9b8868fea7))
* **dashboard:** keep Models dialogs within phone screens ([#2438](https://github.com/The-Vibe-Company/armada/issues/2438)) ([5eae24f](https://github.com/The-Vibe-Company/armada/commit/5eae24ffec5622d1ef4d826bff1cb2422f8145ba))
* **docker-host:** isolate periodic expiry checks by allocation ([#2436](https://github.com/The-Vibe-Company/armada/issues/2436)) ([ac86255](https://github.com/The-Vibe-Company/armada/commit/ac862554bbe0532f23bd58a09f069d8c8319446f))
* **runtime:** resolve managed GitHub command repositories ([#2440](https://github.com/The-Vibe-Company/armada/issues/2440)) ([fb9eb49](https://github.com/The-Vibe-Company/armada/commit/fb9eb4994b6c3163a673137e01fc15e4995b0731))
* **server:** skip native usage fan-out on inactive compute ([#2450](https://github.com/The-Vibe-Company/armada/issues/2450)) ([112bfcb](https://github.com/The-Vibe-Company/armada/commit/112bfcb16335a21c3e2c42e508dd981f3acbb2d4))
* **server:** trace preservation caller and capture identity ([#2448](https://github.com/The-Vibe-Company/armada/issues/2448)) ([a1aec1b](https://github.com/The-Vibe-Company/armada/commit/a1aec1b106e864efa02530234a7f1a06fe5ac7b8))

## [2.49.1](https://github.com/The-Vibe-Company/armada/compare/v2.49.0...v2.49.1) (2026-11-16)


### Bug Fixes

* **ci:** reject unsupported standalone migration applies ([#2424](https://github.com/The-Vibe-Company/armada/issues/2424)) ([6fbcfe1](https://github.com/The-Vibe-Company/armada/commit/6fbcfe18fbb3da64c3b22ab2ba480f0e47f13a34))
* **dev:** reject occupied fixture servers before local test runs ([#2425](https://github.com/The-Vibe-Company/armada/issues/2425)) ([718f843](https://github.com/The-Vibe-Company/armada/commit/718f8436189e68370d0afc1031391eb8f8f9f79d))
* **mcp:** accept durable runtime control request IDs ([#2426](https://github.com/The-Vibe-Company/armada/issues/2426)) ([c4f8779](https://github.com/The-Vibe-Company/armada/commit/c4f87794b7427a25bfd17ce545f1f6a94bb15c54))
* **mcp:** preserve runtime log failure metadata ([#2427](https://github.com/The-Vibe-Company/armada/issues/2427)) ([4185d3f](https://github.com/The-Vibe-Company/armada/commit/4185d3f340ff881449e8e85b37d2c60093891fe4))
* **release:** prove exact source commit at deployment health gate ([#2423](https://github.com/The-Vibe-Company/armada/issues/2423)) ([9680818](https://github.com/The-Vibe-Company/armada/commit/96808182f13cba47b6b35f7e2fcb40d044d3922f))
* **test:** repair required PostgreSQL release contracts ([#2431](https://github.com/The-Vibe-Company/armada/issues/2431)) ([4e4c8cb](https://github.com/The-Vibe-Company/armada/commit/4e4c8cb45b54da909a774c81c71408324aa98e88))

## [2.49.0](https://github.com/The-Vibe-Company/armada/compare/v2.48.0...v2.49.0) (2026-11-16)


### Features

* **accounts:** enforce per-model agent limits ([#2402](https://github.com/The-Vibe-Company/armada/issues/2402)) ([3c9aefe](https://github.com/The-Vibe-Company/armada/commit/3c9aefecd86f21207e0db70eb4f90584b0adb193))
* **dashboard:** rebuild Models on the Providers settings pattern ([#2392](https://github.com/The-Vibe-Company/armada/issues/2392)) ([0637c4c](https://github.com/The-Vibe-Company/armada/commit/0637c4c8df346fcf5bfb6a9602b17fb80bd76ee4))


### Bug Fixes

* **accounts:** apply default agent limits to every creation path ([#2414](https://github.com/The-Vibe-Company/armada/issues/2414)) ([3a9386b](https://github.com/The-Vibe-Company/armada/commit/3a9386b6eba9454c69a4c0de009dfbdcd89d6aea))
* **accounts:** exclude deleted accounts from automatic selection ([#2413](https://github.com/The-Vibe-Company/armada/issues/2413)) ([58634ef](https://github.com/The-Vibe-Company/armada/commit/58634efb9f401b067ca311bdb6cbd49444526bf5))
* **cli:** bind saved logins to their issuing server ([#2333](https://github.com/The-Vibe-Company/armada/issues/2333)) ([361932c](https://github.com/The-Vibe-Company/armada/commit/361932cf513e9506903c442b412ebe9f185f7f63))
* **cli:** reject invalid successful API receipts ([#2391](https://github.com/The-Vibe-Company/armada/issues/2391)) ([3ea477f](https://github.com/The-Vibe-Company/armada/commit/3ea477f446238c64d8d2960eba07891abef26081))
* **cli:** share uncertain-outcome recovery across launch variants ([#2389](https://github.com/The-Vibe-Company/armada/issues/2389)) ([8eb2e6e](https://github.com/The-Vibe-Company/armada/commit/8eb2e6e2dab5c8cbd308cb7dabe3908fb051ff89))
* **cli:** terminate quietly when stdout pipe closes ([#2388](https://github.com/The-Vibe-Company/armada/issues/2388)) ([a7c5fd7](https://github.com/The-Vibe-Company/armada/commit/a7c5fd70e94f4bda495634ace99172b9ff2ad7b6))
* **dashboard:** align theme, navigation and resource tag identity ([#2373](https://github.com/The-Vibe-Company/armada/issues/2373)) ([781cd3c](https://github.com/The-Vibe-Company/armada/commit/781cd3c2e75e8a98f3b3e525fc5e657f24eb485e))
* **dashboard:** explicitly project user-JWT row columns ([#2404](https://github.com/The-Vibe-Company/armada/issues/2404)) ([410bfaf](https://github.com/The-Vibe-Company/armada/commit/410bfaf725501fd751d3dd187d4e20ad375dba86))
* **dashboard:** recover sibling mutation forms without losing drafts ([#2386](https://github.com/The-Vibe-Company/armada/issues/2386)) ([7a1af3b](https://github.com/The-Vibe-Company/armada/commit/7a1af3ba362ea5b6cc04973821cf673c9d471372))
* **dashboard:** retain completed outcomes after sandbox failure ([#2403](https://github.com/The-Vibe-Company/armada/issues/2403)) ([52f3046](https://github.com/The-Vibe-Company/armada/commit/52f30461916bf55c5712106120a4a1ff450d13a5))
* **dashboard:** share sandbox attention and retain failed outcomes ([#2401](https://github.com/The-Vibe-Company/armada/issues/2401)) ([372ca1f](https://github.com/The-Vibe-Company/armada/commit/372ca1fe05bffa2beae14575268bfdc26e769c06))
* **docker-host:** preserve reconciliation after registrant retirement ([#2359](https://github.com/The-Vibe-Company/armada/issues/2359)) ([3db9a62](https://github.com/The-Vibe-Company/armada/commit/3db9a62b1de60ac3184a93c55f41524cd175f15c))
* **docker-host:** reconcile verified local allocation loss ([#2355](https://github.com/The-Vibe-Company/armada/issues/2355)) ([32d8746](https://github.com/The-Vibe-Company/armada/commit/32d8746de74c70cbcb609d41433752ab9f0aa026))
* **docker:** start explicit repository prompts in their checkout ([#2379](https://github.com/The-Vibe-Company/armada/issues/2379)) ([c214884](https://github.com/The-Vibe-Company/armada/commit/c21488475b1379b4c0e1ff810102881bca04a9d6))
* **goldens:** require current admin to withdraw org goldens ([#2378](https://github.com/The-Vibe-Company/armada/issues/2378)) ([83d379d](https://github.com/The-Vibe-Company/armada/commit/83d379d97fec1c185e573b52d3a21f6ac0ef4756))
* **modal:** preserve gRPC failure categories and retryability ([#2387](https://github.com/The-Vibe-Company/armada/issues/2387)) ([cb46309](https://github.com/The-Vibe-Company/armada/commit/cb46309b4cee20b6371fdfa0e459e4ec8a051cf1))
* **routines:** retain actionable template launch refusals ([#2390](https://github.com/The-Vibe-Company/armada/issues/2390)) ([b705630](https://github.com/The-Vibe-Company/armada/commit/b7056308c6ebfdb4861b9b7f8efb12d62d695954))
* **server:** recover abandoned native queue claims ([#2351](https://github.com/The-Vibe-Company/armada/issues/2351)) ([6c27098](https://github.com/The-Vibe-Company/armada/commit/6c27098da0b831e12e590747b37026791c35fe31))


### Performance Improvements

* **smoke:** observe Modal and Docker parity concurrently ([#2406](https://github.com/The-Vibe-Company/armada/issues/2406)) ([5b55b23](https://github.com/The-Vibe-Company/armada/commit/5b55b23289bd7866f2a8ffef4c3f9d958b7447fa))

## [2.48.0](https://github.com/The-Vibe-Company/armada/compare/v2.47.0...v2.48.0) (2026-11-16)


### Features

* **docker-host:** report free disk and enforce a launch floor ([#2317](https://github.com/The-Vibe-Company/armada/issues/2317)) ([e991318](https://github.com/The-Vibe-Company/armada/commit/e991318f159649ec04f2b6c35191ee45c4585cb5))


### Bug Fixes

* **cli:** enforce command flags and JSON output contracts ([#2337](https://github.com/The-Vibe-Company/armada/issues/2337)) ([47bd0d9](https://github.com/The-Vibe-Company/armada/commit/47bd0d91c1180e2be188d025fb33891757f0385f))
* **core:** preserve launch outcomes across admission cleanup failures ([#2349](https://github.com/The-Vibe-Company/armada/issues/2349)) ([2036ec7](https://github.com/The-Vibe-Company/armada/commit/2036ec72b795909573ae0f79088bc22c6a90f277))
* **dashboard:** preserve forms after unconfirmed mutation requests ([#2368](https://github.com/The-Vibe-Company/armada/issues/2368)) ([b03562d](https://github.com/The-Vibe-Company/armada/commit/b03562dac53bafbb106f36e20e2bba5d5ffbfe16))
* **dashboard:** preserve section when switching organizations ([#2367](https://github.com/The-Vibe-Company/armada/issues/2367)) ([c86b113](https://github.com/The-Vibe-Company/armada/commit/c86b11335cc8d5786730a2612f26d02bcf6d88f8))
* **dashboard:** restore Docker launch tools and skill controls ([#2358](https://github.com/The-Vibe-Company/armada/issues/2358)) ([033a3c0](https://github.com/The-Vibe-Company/armada/commit/033a3c051a4b51790f5bc436f098a872c4939e2e))
* **dashboard:** scope recovery sends to attention episodes ([#2336](https://github.com/The-Vibe-Company/armada/issues/2336)) ([108333f](https://github.com/The-Vibe-Company/armada/commit/108333fcec1f049a999a0f4991e20e58432bd77c))
* **docker-host:** enforce physical expiry independently of mailbox work ([#2354](https://github.com/The-Vibe-Company/armada/issues/2354)) ([e0f994c](https://github.com/The-Vibe-Company/armada/commit/e0f994c3df42f71b658fdac8abd1289806bfcfe4))
* **docker-host:** preserve retention discovery through compaction ([#2356](https://github.com/The-Vibe-Company/armada/issues/2356)) ([0251770](https://github.com/The-Vibe-Company/armada/commit/025177098beaaad19c79e11e7438a619f2325ad1))
* **docker:** distinguish store outages from authorization denials ([#2350](https://github.com/The-Vibe-Company/armada/issues/2350)) ([722cc1d](https://github.com/The-Vibe-Company/armada/commit/722cc1d7e5e28e1a58452152a2d1b4f33c80dc0f))
* **launch:** persist and replay known launch refusals ([#2352](https://github.com/The-Vibe-Company/armada/issues/2352)) ([ede34bf](https://github.com/The-Vibe-Company/armada/commit/ede34bf8087a51b18ce7cdc25bb61694b9cccf73))
* **runtime:** diagnose Docker and Modal GitHub credential failures ([#2364](https://github.com/The-Vibe-Company/armada/issues/2364)) ([f4b4085](https://github.com/The-Vibe-Company/armada/commit/f4b40857b93e64ec6097c6c497b1c3486c799ea9))
* **runtime:** preserve actionable native harness failure causes ([#2338](https://github.com/The-Vibe-Company/armada/issues/2338)) ([a72d91f](https://github.com/The-Vibe-Company/armada/commit/a72d91fdbc176b22a40725fb18680c43e41fe2c6))
* **server:** report actual queued prompt waiting cause ([#2335](https://github.com/The-Vibe-Company/armada/issues/2335)) ([efa303c](https://github.com/The-Vibe-Company/armada/commit/efa303c61061111f3a5037dac04919722b5ae748))

## [2.47.0](https://github.com/The-Vibe-Company/armada/compare/v2.46.4...v2.47.0) (2026-11-16)


### Features

* **docker-host:** reclaim old official images and expose retention controls ([#2306](https://github.com/The-Vibe-Company/armada/issues/2306)) ([c88a3f8](https://github.com/The-Vibe-Company/armada/commit/c88a3f8f344561a7c553fdc706f734167630f5a4))
* **sandbox:** let scoped agents finish and release compute ([#2307](https://github.com/The-Vibe-Company/armada/issues/2307)) ([9a15643](https://github.com/The-Vibe-Company/armada/commit/9a15643acab678815a52f00e7fb0b871429b0072))


### Bug Fixes

* **dashboard:** confirm template launches through the shared launch path ([#2312](https://github.com/The-Vibe-Company/armada/issues/2312)) ([4f908c2](https://github.com/The-Vibe-Company/armada/commit/4f908c255c9c36369c1255c301e43bd412583aa3))
* **dashboard:** diagnose unavailable statistics safely ([#2303](https://github.com/The-Vibe-Company/armada/issues/2303)) ([bf15cc4](https://github.com/The-Vibe-Company/armada/commit/bf15cc45a2562f1a723883fb2ea1255edb40b759))
* **dashboard:** exercise large organizations and bound resource layouts ([#2310](https://github.com/The-Vibe-Company/armada/issues/2310)) ([51bdbf0](https://github.com/The-Vibe-Company/armada/commit/51bdbf026842420dc7141d72c5dfd645693c85a2))
* **runtime:** diagnose Docker startup failures with actionable sub-reasons ([#2311](https://github.com/The-Vibe-Company/armada/issues/2311)) ([62ec506](https://github.com/The-Vibe-Company/armada/commit/62ec506367cfe2dd0811c9c8effb83bbe7713308))

## [2.46.4](https://github.com/The-Vibe-Company/armada/compare/v2.46.3...v2.46.4) (2026-11-16)


### Bug Fixes

* **dashboard:** bound sandbox enrichment reads ([#2281](https://github.com/The-Vibe-Company/armada/issues/2281)) ([6c7ccb8](https://github.com/The-Vibe-Company/armada/commit/6c7ccb875adf2338bd6101419d6420fd35c7a44c))
* **docker:** accept initial actor epoch for launch reservations ([#2285](https://github.com/The-Vibe-Company/armada/issues/2285)) ([8d3c987](https://github.com/The-Vibe-Company/armada/commit/8d3c987ce818e12ba65387389ac2090330a04a8f))
* **queue:** settle stranded receipts and report genuine slot waits ([#2291](https://github.com/The-Vibe-Company/armada/issues/2291)) ([fa04985](https://github.com/The-Vibe-Company/armada/commit/fa04985f6b02d77dbfb244efb8db8048d34c57ff))

## [2.46.3](https://github.com/The-Vibe-Company/armada/compare/v2.46.2...v2.46.3) (2026-11-16)


### Bug Fixes

* **server:** unblock unlimited account turn dispatch ([#2270](https://github.com/The-Vibe-Company/armada/issues/2270)) ([db2667f](https://github.com/The-Vibe-Company/armada/commit/db2667fc2a8a769b17f4d996c63a7334ec0e9ea8))
* **test:** release shared PGlite heaps after file teardown ([#2271](https://github.com/The-Vibe-Company/armada/issues/2271)) ([48d236a](https://github.com/The-Vibe-Company/armada/commit/48d236a2e53340c07633a1e3db091a9f0df88061))

## [2.46.2](https://github.com/The-Vibe-Company/armada/compare/v2.46.1...v2.46.2) (2026-11-16)


### Bug Fixes

* **docker:** identify reservation database failures safely ([#2256](https://github.com/The-Vibe-Company/armada/issues/2256)) ([3a0ca28](https://github.com/The-Vibe-Company/armada/commit/3a0ca28cfeee136f2e9fe2998b895c777a1b270b))

## [2.46.1](https://github.com/The-Vibe-Company/armada/compare/v2.46.0...v2.46.1) (2026-11-16)


### Bug Fixes

* **docker:** report pre-dispatch launch failures with safe reasons ([#2241](https://github.com/The-Vibe-Company/armada/issues/2241)) ([7e7e62a](https://github.com/The-Vibe-Company/armada/commit/7e7e62afa71f0887b5b9170cafc645b24e9a5b15))

## [2.46.0](https://github.com/The-Vibe-Company/armada/compare/v2.45.0...v2.46.0) (2026-11-16)


### Features

* **accounts:** free turn slots and queue account-bound prompts ([#2160](https://github.com/The-Vibe-Company/armada/issues/2160)) ([0a13c7f](https://github.com/The-Vibe-Company/armada/commit/0a13c7f4138eff4ff99e6369acbcaa0853a59403))
* **dashboard:** clarify model accounts and account setup ([#2179](https://github.com/The-Vibe-Company/armada/issues/2179)) ([a873307](https://github.com/The-Vibe-Company/armada/commit/a873307269cb43339b812652b972a69dd1557027))
* **dashboard:** clarify organization, connections, skills and variables ([#2215](https://github.com/The-Vibe-Company/armada/issues/2215)) ([9138f49](https://github.com/The-Vibe-Company/armada/commit/9138f49881c5e74af51b44f6102a7745c0540719))
* **dashboard:** clarify own server identity details ([#2204](https://github.com/The-Vibe-Company/armada/issues/2204)) ([3c731ac](https://github.com/The-Vibe-Company/armada/commit/3c731ac2814caabbad57dc2cdc46f28ac68a94ba))
* **dashboard:** clarify snapshot rows and technical details ([#2200](https://github.com/The-Vibe-Company/armada/issues/2200)) ([11f2191](https://github.com/The-Vibe-Company/armada/commit/11f2191c4f76f342e7a1d078b1bb3ad868b2a318))
* **dashboard:** group snapshots by readiness and server ([#2203](https://github.com/The-Vibe-Company/armada/issues/2203)) ([4549a69](https://github.com/The-Vibe-Company/armada/commit/4549a69601cc38a3776c0651a96a6b1028ad076a))
* **dashboard:** make template setup and launches readable ([#2197](https://github.com/The-Vibe-Company/armada/issues/2197)) ([6ae8e88](https://github.com/The-Vibe-Company/armada/commit/6ae8e8845fcde8a31a49d9e4e390d4e369890a27))
* **dashboard:** offer Boat runtime model connection checks ([#2229](https://github.com/The-Vibe-Company/armada/issues/2229)) ([12925ba](https://github.com/The-Vibe-Company/armada/commit/12925ba12c4606cc533e6915d6bd9e09656801c2))
* **dashboard:** open sandbox launch dialog directly ([#2196](https://github.com/The-Vibe-Company/armada/issues/2196)) ([26c7ef2](https://github.com/The-Vibe-Company/armada/commit/26c7ef2d7572e8e7ab92ec8fc99896fc5c6e958d))
* **dashboard:** rebuild launch sentence and model account picker ([#2177](https://github.com/The-Vibe-Company/armada/issues/2177)) ([e29e902](https://github.com/The-Vibe-Company/armada/commit/e29e902fb3df95feb27c26ab96f17df8fd79bd22))
* **dashboard:** rebuild the new snapshot form ([#2195](https://github.com/The-Vibe-Company/armada/issues/2195)) ([530a1fc](https://github.com/The-Vibe-Company/armada/commit/530a1fc275b6931c903da076e78fc8945fd0d0d4))
* **dashboard:** redesign sandbox page and activity list ([#2208](https://github.com/The-Vibe-Company/armada/issues/2208)) ([a14a1d7](https://github.com/The-Vibe-Company/armada/commit/a14a1d71787e7f6740bcf6dc53b80d3d2dba2903))
* **dashboard:** regroup navigation and unify Machines ([#2214](https://github.com/The-Vibe-Company/armada/issues/2214)) ([f3afdee](https://github.com/The-Vibe-Company/armada/commit/f3afdee75354eb9687ed11f7bdb248979e67d6e4))
* **dashboard:** share sentence-based launch controls ([#2192](https://github.com/The-Vibe-Company/armada/issues/2192)) ([178bb95](https://github.com/The-Vibe-Company/armada/commit/178bb95a5fba35ed7020558ce273c792a4f08b03))
* **dashboard:** simplify routines and run history ([#2213](https://github.com/The-Vibe-Company/armada/issues/2213)) ([6b44278](https://github.com/The-Vibe-Company/armada/commit/6b44278314a6ee2cbf7269d9365b94610a1f29cc))
* **dashboard:** simplify Tools setup and launch selection ([#2207](https://github.com/The-Vibe-Company/armada/issues/2207)) ([7d6fc3a](https://github.com/The-Vibe-Company/armada/commit/7d6fc3a7438a28815d5e863b75a78281f883b4ce))
* **server:** add per-agent defaults and account retry metadata ([#2178](https://github.com/The-Vibe-Company/armada/issues/2178)) ([61f3ffc](https://github.com/The-Vibe-Company/armada/commit/61f3ffc72e07507c3a6dfa8922bd5bae0feceb36))


### Bug Fixes

* **dashboard:** finish launch and template redesign polish ([#2226](https://github.com/The-Vibe-Company/armada/issues/2226)) ([359303a](https://github.com/The-Vibe-Company/armada/commit/359303aaa862256240da0bfbf1817c998763a805))
* **dashboard:** finish model account mockup alignment ([#2191](https://github.com/The-Vibe-Company/armada/issues/2191)) ([f92687e](https://github.com/The-Vibe-Company/armada/commit/f92687ee63ef92a96af3d00df61f520b4535c85e))
* **dashboard:** keep launch discovery off sandbox list critical path ([#2224](https://github.com/The-Vibe-Company/armada/issues/2224)) ([74ec6f9](https://github.com/The-Vibe-Company/armada/commit/74ec6f915cc7679f00640b780394021c1e482a33))
* **dashboard:** keep snapshot choices inside the build sentence ([#2202](https://github.com/The-Vibe-Company/armada/issues/2202)) ([d5bf73d](https://github.com/The-Vibe-Company/armada/commit/d5bf73db48d25b7ebd0eed7156045e9d87a58045))
* **dashboard:** refine sandbox attention and responsive details ([#2220](https://github.com/The-Vibe-Company/armada/issues/2220)) ([389785d](https://github.com/The-Vibe-Company/armada/commit/389785d70fd00013f30968aa67863374fe50b8c6))
* **docker-host:** support independent server installations ([#2170](https://github.com/The-Vibe-Company/armada/issues/2170)) ([5f18da5](https://github.com/The-Vibe-Company/armada/commit/5f18da5f5c30a4b036597c11f3133c6348584fe2))
* **server:** batch sandbox list prompt identity reads ([#2233](https://github.com/The-Vibe-Company/armada/issues/2233)) ([790dea7](https://github.com/The-Vibe-Company/armada/commit/790dea7bfc56d06ad1d9aafc1c39ba65534e5507))
* **server:** preserve queued prompt identity across evidence and outcomes ([#2212](https://github.com/The-Vibe-Company/armada/issues/2212)) ([ed149ff](https://github.com/The-Vibe-Company/armada/commit/ed149ff3b23b5710d9d9f0e482f1df6d99e5e35a))
* **server:** preserve queued prompt identity in usage reads ([#2201](https://github.com/The-Vibe-Company/armada/issues/2201)) ([bf97054](https://github.com/The-Vibe-Company/armada/commit/bf970547aba2099f0e8ddfafd9600d244ed72fd9))
* **server:** preserve queued prompt identity in wait responses ([#2190](https://github.com/The-Vibe-Company/armada/issues/2190)) ([99170e7](https://github.com/The-Vibe-Company/armada/commit/99170e77c92106cf9ddd5d08b06b0962c40cae2f))

## [2.45.0](https://github.com/The-Vibe-Company/armada/compare/v2.44.1...v2.45.0) (2026-11-15)


### Features

* **docker-host:** retain and safely clean finished sandboxes ([#2158](https://github.com/The-Vibe-Company/armada/issues/2158)) ([58c08cd](https://github.com/The-Vibe-Company/armada/commit/58c08cdfc24d2dc389e74682bc1e5e751b165ea1))


### Bug Fixes

* **runtime:** eliminate cross-file OpenCode observer mock pollution ([#2163](https://github.com/The-Vibe-Company/armada/issues/2163)) ([96c3e8d](https://github.com/The-Vibe-Company/armada/commit/96c3e8d02ae4658ffb03ce3e80bc28463cf83913))

## [2.44.1](https://github.com/The-Vibe-Company/armada/compare/v2.44.0...v2.44.1) (2026-11-15)


### Bug Fixes

* **runtime:** isolate OpenCode retry observer tests and close streams ([#2144](https://github.com/The-Vibe-Company/armada/issues/2144)) ([e02d3b9](https://github.com/The-Vibe-Company/armada/commit/e02d3b953b98f139c66de477d025c2eab053dac1))

## [2.44.0](https://github.com/The-Vibe-Company/armada/compare/v2.43.0...v2.44.0) (2026-11-15)


### Features

* **accounts:** test model connections on running Boat runtimes ([#2120](https://github.com/The-Vibe-Company/armada/issues/2120)) ([79a0c83](https://github.com/The-Vibe-Company/armada/commit/79a0c83b27fc9e312382d4df2d8fa913c44410a0))
* **smoke:** prove dashboard and CLI stop request parity ([#2101](https://github.com/The-Vibe-Company/armada/issues/2101)) ([8475c67](https://github.com/The-Vibe-Company/armada/commit/8475c6771ff007d690033768fd6d69b6487920bd))


### Bug Fixes

* **cli:** avoid unknown-outcome warning for Docker launch refusals ([#2103](https://github.com/The-Vibe-Company/armada/issues/2103)) ([beaba7a](https://github.com/The-Vibe-Company/armada/commit/beaba7aa54caf8498d10b1ee601a46632d684093))
* **cli:** show bare host usage before account setup ([#2095](https://github.com/The-Vibe-Company/armada/issues/2095)) ([9b97f7a](https://github.com/The-Vibe-Company/armada/commit/9b97f7a02e4a4f8226eb4cb45adf0923865c4595))
* **cli:** show bare resource indexes before account setup ([#2100](https://github.com/The-Vibe-Company/armada/issues/2100)) ([1bdecb8](https://github.com/The-Vibe-Company/armada/commit/1bdecb891553532961cd670608d990b6ff3f6fae))
* **dashboard:** align landing and sandbox snapshot terminology ([#2118](https://github.com/The-Vibe-Company/armada/issues/2118)) ([bd13ed4](https://github.com/The-Vibe-Company/armada/commit/bd13ed48d45fc91185bfb263dc5b02e24100f787))
* **launch:** automatically select Boat runtime for OpenCode ([#2106](https://github.com/The-Vibe-Company/armada/issues/2106)) ([53ae31c](https://github.com/The-Vibe-Company/armada/commit/53ae31c1469c10ce7be010522a86cbef4e698502))
* **lifecycle:** fence authority-loss stops into operator custody ([#2113](https://github.com/The-Vibe-Company/armada/issues/2113)) ([889ab83](https://github.com/The-Vibe-Company/armada/commit/889ab832b593892384dbd0d3a2fd694e1555c2cd))
* **release:** reject gaps in forward staging history ([#2115](https://github.com/The-Vibe-Company/armada/issues/2115)) ([ea48e83](https://github.com/The-Vibe-Company/armada/commit/ea48e83af51583980c9fcd0e18bcabd87ae3b372))
* **release:** tolerate known forward staging migration history ([#2094](https://github.com/The-Vibe-Company/armada/issues/2094)) ([d375422](https://github.com/The-Vibe-Company/armada/commit/d375422102149a2fa77e798d7ce6018b49083209))
* **runtime:** surface OpenCode native retry waits ([#2097](https://github.com/The-Vibe-Company/armada/issues/2097)) ([0341a04](https://github.com/The-Vibe-Company/armada/commit/0341a048017c74eae37eb7278e79e4ccc8d4019b))
* **server:** log launch failure causes and document migration recovery ([#2111](https://github.com/The-Vibe-Company/armada/issues/2111)) ([2f373a8](https://github.com/The-Vibe-Company/armada/commit/2f373a864cc0b2e8b4fa173a1a1868e5b1170069))


### Performance Improvements

* **ci:** reuse authenticated exact-SHA staging smoke evidence ([#2110](https://github.com/The-Vibe-Company/armada/issues/2110)) ([0efbb1a](https://github.com/The-Vibe-Company/armada/commit/0efbb1a63e401693d893c6154fc72e6d6eac5ba2))
* **dashboard:** avoid eager sidebar page renders ([#2119](https://github.com/The-Vibe-Company/armada/issues/2119)) ([6788eea](https://github.com/The-Vibe-Company/armada/commit/6788eea1176347b5459db439cdfdd4ec2f0542ce))
* **dashboard:** overlap sandbox detail enrichment reads ([#2127](https://github.com/The-Vibe-Company/armada/issues/2127)) ([f06198c](https://github.com/The-Vibe-Company/armada/commit/f06198ca725b119b554a877277cfb05b9cd880cf))

## [2.43.0](https://github.com/The-Vibe-Company/armada/compare/v2.42.0...v2.43.0) (2026-11-15)


### Features

* **accounts:** limit concurrent agents per model account ([#2085](https://github.com/The-Vibe-Company/armada/issues/2085)) ([9fc9165](https://github.com/The-Vibe-Company/armada/commit/9fc9165f751a15d38fc0c0403337c456a55cb933))
* **dashboard:** launch directly on hosts beside snapshots ([#2091](https://github.com/The-Vibe-Company/armada/issues/2091)) ([969dce6](https://github.com/The-Vibe-Company/armada/commit/969dce631d1cdedf3eb802be160fbbaa98ee57cc))
* **ios:** display model provider retry status ([#2089](https://github.com/The-Vibe-Company/armada/issues/2089)) ([833bec6](https://github.com/The-Vibe-Company/armada/commit/833bec6ec7de3ad6d9bf79ab1bf08726a4b8be18))
* **runtime:** survive model throttling and expose retry waits ([#2086](https://github.com/The-Vibe-Company/armada/issues/2086)) ([3dc7ece](https://github.com/The-Vibe-Company/armada/commit/3dc7ece24a06b25ab377d09a961d960881cbbfd0))


### Bug Fixes

* **cli:** show bare snapshot usage before account setup ([#2088](https://github.com/The-Vibe-Company/armada/issues/2088)) ([5eb45dd](https://github.com/The-Vibe-Company/armada/commit/5eb45dd2a67a7d0ab83b1bfed070a2300eb9f6db))

## [2.42.0](https://github.com/The-Vibe-Company/armada/compare/v2.41.0...v2.42.0) (2026-11-15)


### Features

* **smoke:** prove Boat runtime OpenCode MCP lifecycle ([#2077](https://github.com/The-Vibe-Company/armada/issues/2077)) ([c77d677](https://github.com/The-Vibe-Company/armada/commit/c77d677d82e7d3a64367f09a22e93cd8c482c1c3))
* **smoke:** verify host-bound Docker snapshot launches ([#2079](https://github.com/The-Vibe-Company/armada/issues/2079)) ([09dcad2](https://github.com/The-Vibe-Company/armada/commit/09dcad292cc7ca75a813ca106035bf7c86f6c1f3))


### Bug Fixes

* **cli:** allow root help alias before profile login ([#2074](https://github.com/The-Vibe-Company/armada/issues/2074)) ([12bcb3c](https://github.com/The-Vibe-Company/armada/commit/12bcb3c5e8954e6d60d24e8ee1d2bd889db9f7d2))
* **cli:** focus local Docker host command help ([#2076](https://github.com/The-Vibe-Company/armada/issues/2076)) ([ecbd135](https://github.com/The-Vibe-Company/armada/commit/ecbd1359dcf08cfc2c52922f2367d3b5f382b861))
* **cli:** format unknown command errors for JSON callers ([#2082](https://github.com/The-Vibe-Company/armada/issues/2082)) ([282c572](https://github.com/The-Vibe-Company/armada/commit/282c572c95f4c934d7811477361a0cfdfc55d9b7))
* **cli:** format unknown snapshot commands for JSON callers ([#2084](https://github.com/The-Vibe-Company/armada/issues/2084)) ([1e4db71](https://github.com/The-Vibe-Company/armada/commit/1e4db712593f99f605c953b64b13b44498324362))
* **smoke:** settle cleanup receipts for absent sandboxes ([#2081](https://github.com/The-Vibe-Company/armada/issues/2081)) ([4c9eb50](https://github.com/The-Vibe-Company/armada/commit/4c9eb504adf304992e5c8afa9b19b679f159c418))

## [2.41.0](https://github.com/The-Vibe-Company/armada/compare/v2.40.0...v2.41.0) (2026-11-15)


### Features

* **dashboard:** discover Boat OpenCode runtime launch support ([#2072](https://github.com/The-Vibe-Company/armada/issues/2072)) ([f7d7821](https://github.com/The-Vibe-Company/armada/commit/f7d7821ddb38b0ea57a16c23eb902875ec8a15e9))
* **runtime:** enable OpenCode on Boat shared runtime ([#2058](https://github.com/The-Vibe-Company/armada/issues/2058)) ([7531769](https://github.com/The-Vibe-Company/armada/commit/75317690ef3bc8117168593b1e009a8af8fe1f81))
* **sandbox:** expose logical expiry warnings [trial] ([#2054](https://github.com/The-Vibe-Company/armada/issues/2054)) ([95e6816](https://github.com/The-Vibe-Company/armada/commit/95e681680edc01d865826410c2a7d55fc3bef4e0))
* **smoke:** verify OpenCode MCP native proof on Docker ([#2068](https://github.com/The-Vibe-Company/armada/issues/2068)) ([0c9a973](https://github.com/The-Vibe-Company/armada/commit/0c9a9737ce0404c67c1daf4c4dbe6cd7d1842232))


### Bug Fixes

* **accounts:** support Morph accounts in OpenCode ([#2066](https://github.com/The-Vibe-Company/armada/issues/2066)) ([e779b16](https://github.com/The-Vibe-Company/armada/commit/e779b16da544ee2847dd045bac011c3f4491060e))
* **cli:** clarify application secret lifecycle help ([#2070](https://github.com/The-Vibe-Company/armada/issues/2070)) ([3efcc76](https://github.com/The-Vibe-Company/armada/commit/3efcc76fe3bcf015a50da1cca3dd582ebc249d0f))
* **cli:** clarify application vault set help ([#2067](https://github.com/The-Vibe-Company/armada/issues/2067)) ([5273dd2](https://github.com/The-Vibe-Company/armada/commit/5273dd2e13c97650d851df5e822a00208e7179f4))
* **cli:** clarify routine configuration help ([#2059](https://github.com/The-Vibe-Company/armada/issues/2059)) ([7e28d7a](https://github.com/The-Vibe-Company/armada/commit/7e28d7a4cd088fd6f2ab72a9cbaf4a574ba31063))
* **cli:** clarify routine state-change help ([#2050](https://github.com/The-Vibe-Company/armada/issues/2050)) ([f085c5e](https://github.com/The-Vibe-Company/armada/commit/f085c5eaf76ece24d8755765a998a07a20aac122))
* **cli:** focus application vault reader help ([#2064](https://github.com/The-Vibe-Company/armada/issues/2064)) ([dd92f40](https://github.com/The-Vibe-Company/armada/commit/dd92f40ed97cdf4953ae331f5cfd91e6e4cf0e40))
* **cli:** focus routine family navigation help ([#2062](https://github.com/The-Vibe-Company/armada/issues/2062)) ([972a177](https://github.com/The-Vibe-Company/armada/commit/972a177a1a399b0e1de67bbb51a4536325f66c48))
* **cli:** focus scheduled routine reader help ([#2049](https://github.com/The-Vibe-Company/armada/issues/2049)) ([172a9f9](https://github.com/The-Vibe-Company/armada/commit/172a9f9bb185fbd5476e30dbc3cb7e77f3e25b6a))
* **cli:** focus template definition help ([#2047](https://github.com/The-Vibe-Company/armada/issues/2047)) ([050d4f8](https://github.com/The-Vibe-Company/armada/commit/050d4f8e4fbfd565d43fbb48543b82cf03ee1dda))
* **cli:** focus template family navigation help ([#2048](https://github.com/The-Vibe-Company/armada/issues/2048)) ([1318b59](https://github.com/The-Vibe-Company/armada/commit/1318b59ad981404455d552388977d14c5fb269c4))
* **cli:** separate application vault navigation help ([#2073](https://github.com/The-Vibe-Company/armada/issues/2073)) ([dd3c4f0](https://github.com/The-Vibe-Company/armada/commit/dd3c4f0486612b8f3f28b5898dd4a398231d0e89))
* **dashboard:** enable OpenCode for Docker snapshot launches ([#2063](https://github.com/The-Vibe-Company/armada/issues/2063)) ([05bcfc3](https://github.com/The-Vibe-Company/armada/commit/05bcfc3b537984293e93d6261def6a270541e8c8))
* **ios:** explain idle steer refusal with normal-send guidance [trial] ([#2053](https://github.com/The-Vibe-Company/armada/issues/2053)) ([e01d19e](https://github.com/The-Vibe-Company/armada/commit/e01d19e5440b96ba1377a381dc9745a089e0581f))
* **launch:** support custom model endpoints on Boat ([#2056](https://github.com/The-Vibe-Company/armada/issues/2056)) ([496e33e](https://github.com/The-Vibe-Company/armada/commit/496e33e8e6841f867db78765b0c23249737ee454))
* **runtime:** recover Codex turns after model provider rate limits ([#2071](https://github.com/The-Vibe-Company/armada/issues/2071)) ([c01c986](https://github.com/The-Vibe-Company/armada/commit/c01c986da329f5d7dcadb3a280dba986b40cf100))

## [2.40.0](https://github.com/The-Vibe-Company/armada/compare/v2.39.1...v2.40.0) (2026-11-15)


### Features

* **smoke:** exercise dashboard and CLI follow-up request parity ([#2031](https://github.com/The-Vibe-Company/armada/issues/2031)) ([abd4e0d](https://github.com/The-Vibe-Company/armada/commit/abd4e0dcbc01b2dd02f9f30b0e9dcacb4ec962be))


### Bug Fixes

* **boat:** include reset hint for exhausted daily starts ([#2037](https://github.com/The-Vibe-Company/armada/issues/2037)) ([844c9a3](https://github.com/The-Vibe-Company/armada/commit/844c9a3acad15c122be8aa06724122419aa6ce54))
* **cli:** clarify template deletion help ([#2045](https://github.com/The-Vibe-Company/armada/issues/2045)) ([8d0f402](https://github.com/The-Vibe-Company/armada/commit/8d0f4020a977631f8d879ae7e9212fc5cee2d713))
* **cli:** focus Docker host navigation help ([#2042](https://github.com/The-Vibe-Company/armada/issues/2042)) ([0759e64](https://github.com/The-Vibe-Company/armada/commit/0759e645a75b7ec72806c0af6164faab382210da))
* **cli:** focus launch help on provider options ([#2041](https://github.com/The-Vibe-Company/armada/issues/2041)) ([eae27c8](https://github.com/The-Vibe-Company/armada/commit/eae27c8deddc09ff74396103c5b09e31d0e1bcb0))
* **cli:** focus template launch help on safe retries ([#2046](https://github.com/The-Vibe-Company/armada/issues/2046)) ([bd8a3f2](https://github.com/The-Vibe-Company/armada/commit/bd8a3f240411a76acab7a27b05474ec4584ab1eb))
* **cli:** focus template reader help ([#2044](https://github.com/The-Vibe-Company/armada/issues/2044)) ([a035fb4](https://github.com/The-Vibe-Company/armada/commit/a035fb47f9cead6aec77bf1d08ed0c2d42bcbcbf))
* **runtime:** bound journal sanitation retained bodies ([#2028](https://github.com/The-Vibe-Company/armada/issues/2028)) ([be5b15f](https://github.com/The-Vibe-Company/armada/commit/be5b15ff873bac48b2ac130ef03cf80c1b20cb8a))
* **security:** mask complete connection URL credentials in logs ([#2038](https://github.com/The-Vibe-Company/armada/issues/2038)) ([ba578f3](https://github.com/The-Vibe-Company/armada/commit/ba578f32eaa1d612827a097130164e3d2048f7ef))

## [2.39.1](https://github.com/The-Vibe-Company/armada/compare/v2.39.0...v2.39.1) (2026-11-15)


### Bug Fixes

* **cli:** focus account family help ([#2023](https://github.com/The-Vibe-Company/armada/issues/2023)) ([dc788c5](https://github.com/The-Vibe-Company/armada/commit/dc788c56d9eb749836bbc691c2573e25e88d863b))
* **cli:** focus GitHub family navigation help ([#2017](https://github.com/The-Vibe-Company/armada/issues/2017)) ([917e1ab](https://github.com/The-Vibe-Company/armada/commit/917e1ab6575e1f878272cd51d62303d002dffcdf))
* **cli:** focus service token family help ([#2012](https://github.com/The-Vibe-Company/armada/issues/2012)) ([757556a](https://github.com/The-Vibe-Company/armada/commit/757556ad6d9d64587b9ae13c53f30149e5186e92))
* **dashboard:** curate self-hosted snapshot action errors ([#2015](https://github.com/The-Vibe-Company/armada/issues/2015)) ([28d168e](https://github.com/The-Vibe-Company/armada/commit/28d168e82e5f171549776be1c40ad7517be2beed))
* **dashboard:** give template skill failures GUI recovery guidance ([#2019](https://github.com/The-Vibe-Company/armada/issues/2019)) ([90de7dc](https://github.com/The-Vibe-Company/armada/commit/90de7dc3968757e2cd29b9b5db195590831b305b))


### Performance Improvements

* **server:** defer sandbox usage aggregation until after pagination ([#2025](https://github.com/The-Vibe-Company/armada/issues/2025)) ([ecf78d2](https://github.com/The-Vibe-Company/armada/commit/ecf78d203d6ceafd7ef9c605c1f06789a584bb5d))
* **server:** list credential metadata in one statement after auth ([#2014](https://github.com/The-Vibe-Company/armada/issues/2014)) ([c9532ae](https://github.com/The-Vibe-Company/armada/commit/c9532ae6d7e5e8c373fc360268e6a4616adcfe30))
* **server:** list named-scope sandboxes in one statement ([#2021](https://github.com/The-Vibe-Company/armada/issues/2021)) ([e2a80f2](https://github.com/The-Vibe-Company/armada/commit/e2a80f28ad4095b8c8044bde301b1a4ac25c62b8))

## [2.39.0](https://github.com/The-Vibe-Company/armada/compare/v2.38.0...v2.39.0) (2026-11-15)


### Features

* **smoke:** prove native MCP tool execution after resume ([#1993](https://github.com/The-Vibe-Company/armada/issues/1993)) ([c931a79](https://github.com/The-Vibe-Company/armada/commit/c931a79109eabda2e30354aaa9bca040c4cca496))


### Bug Fixes

* **cli:** clarify sign-in and profile help ([#1991](https://github.com/The-Vibe-Company/armada/issues/1991)) ([9dffdb0](https://github.com/The-Vibe-Company/armada/commit/9dffdb001492f8cdeeafa1a439b8735f5fc4317b))
* **cli:** focus credential family help on account choices ([#2000](https://github.com/The-Vibe-Company/armada/issues/2000)) ([8b80c0d](https://github.com/The-Vibe-Company/armada/commit/8b80c0defb3363d140c6b135807c10870ec54a75))
* **cli:** focus MCP family navigation help ([#2009](https://github.com/The-Vibe-Company/armada/issues/2009)) ([2eb8d80](https://github.com/The-Vibe-Company/armada/commit/2eb8d80b8437d13af08cf26f8b16b4e99538b706))
* **cli:** focus organization family navigation help ([#2005](https://github.com/The-Vibe-Company/armada/issues/2005)) ([d41fd44](https://github.com/The-Vibe-Company/armada/commit/d41fd4425941e7d9c7c4c7e54669d523693084e7))
* **cli:** focus snapshot family help on provider commands ([#1997](https://github.com/The-Vibe-Company/armada/issues/1997)) ([f6fe79a](https://github.com/The-Vibe-Company/armada/commit/f6fe79ab8522d22541171a1c2b6121233a54c542))
* **dashboard:** guide personal key storage setup and recovery ([#1998](https://github.com/The-Vibe-Company/armada/issues/1998)) ([2b5c7d7](https://github.com/The-Vibe-Company/armada/commit/2b5c7d773e61ea1982168e2ec10ada54548dd990))
* **dashboard:** keep unreadable launch account data opaque ([#2006](https://github.com/The-Vibe-Company/armada/issues/2006)) ([8b75a53](https://github.com/The-Vibe-Company/armada/commit/8b75a5398b5b43a1f093558d945323d86cc5493a))
* **dashboard:** recover unreadable sandbox account choices safely ([#2002](https://github.com/The-Vibe-Company/armada/issues/2002)) ([cf04620](https://github.com/The-Vibe-Company/armada/commit/cf04620e8f9b730c255e0b71667c8e81865e610c))


### Performance Improvements

* **dashboard:** refresh cached Variables content in place ([#1990](https://github.com/The-Vibe-Company/armada/issues/1990)) ([5956836](https://github.com/The-Vibe-Company/armada/commit/595683610a99d8815fbca48642471e004665beba))
* **server:** avoid cold Describe round trips on session pooler ([#2007](https://github.com/The-Vibe-Company/armada/issues/2007)) ([4b931cd](https://github.com/The-Vibe-Company/armada/commit/4b931cdb68432b7662d1fc5d88ddc4e36d30b537))
* **server:** list UUID-scoped sandboxes in one statement ([#1995](https://github.com/The-Vibe-Company/armada/issues/1995)) ([537a388](https://github.com/The-Vibe-Company/armada/commit/537a388e2ee3033f0a16218ea7c8f5c124bf113f))

## [2.38.0](https://github.com/The-Vibe-Company/armada/compare/v2.37.0...v2.38.0) (2026-11-15)


### Features

* **smoke:** prove installed skills after resume ([#1984](https://github.com/The-Vibe-Company/armada/issues/1984)) ([30c9cb4](https://github.com/The-Vibe-Company/armada/commit/30c9cb4a50b696d2cc400c047e4584aa20da1e80))


### Bug Fixes

* **cli:** clarify resource advice help ([#1968](https://github.com/The-Vibe-Company/armada/issues/1968)) ([d3e1a75](https://github.com/The-Vibe-Company/armada/commit/d3e1a75e17b782bddafc05ed368255e18a0bfb27))
* **cli:** clarify snapshot retirement help ([#1975](https://github.com/The-Vibe-Company/armada/issues/1975)) ([f9a21bf](https://github.com/The-Vibe-Company/armada/commit/f9a21bfeb4f3e5cf5a6a274a54c7c9ba2694cffc))
* **cli:** clarify task report command help ([#1972](https://github.com/The-Vibe-Company/armada/issues/1972)) ([12f80ca](https://github.com/The-Vibe-Company/armada/commit/12f80caad9f935e5b7ff3410d7025e7feb86292b))
* **cli:** preserve literal routine arguments when detecting help ([#1982](https://github.com/The-Vibe-Company/armada/issues/1982)) ([6ae534a](https://github.com/The-Vibe-Company/armada/commit/6ae534a9946b95760e87e79092bb9c32a7fc931b))
* **cli:** preserve literal template arguments when detecting help ([#1978](https://github.com/The-Vibe-Company/armada/issues/1978)) ([7861681](https://github.com/The-Vibe-Company/armada/commit/7861681b503b299f253b284ce9224bd77e08144c))
* **cli:** respect vault argument boundaries for long help ([#1986](https://github.com/The-Vibe-Company/armada/issues/1986)) ([3f7f0d7](https://github.com/The-Vibe-Company/armada/commit/3f7f0d70f8bbcf0d821e11f00c25ec64be4e5825))
* **cli:** support short skill help at command boundaries ([#1988](https://github.com/The-Vibe-Company/armada/issues/1988)) ([74c199a](https://github.com/The-Vibe-Company/armada/commit/74c199a63d2dcf842c46785b175cead79b058072))
* **dashboard:** clarify provider action failures and uncertain replacements ([#1973](https://github.com/The-Vibe-Company/armada/issues/1973)) ([4aace1f](https://github.com/The-Vibe-Company/armada/commit/4aace1fb6c30cc276fe97fc40548717e85f660ca))
* **dashboard:** clarify unconfirmed sandbox account changes ([#1987](https://github.com/The-Vibe-Company/armada/issues/1987)) ([f61aef4](https://github.com/The-Vibe-Company/armada/commit/f61aef48c0ee00d8309f11d280cc79ee54ec1c3c))
* **dashboard:** contain skill discovery diagnostics in launch picker ([#1985](https://github.com/The-Vibe-Company/armada/issues/1985)) ([5f5dea8](https://github.com/The-Vibe-Company/armada/commit/5f5dea84748807d17ea93f8881fa79a32600813f))
* **dashboard:** curate model account action errors ([#1971](https://github.com/The-Vibe-Company/armada/issues/1971)) ([f8db9f6](https://github.com/The-Vibe-Company/armada/commit/f8db9f6bea631e7f41004e49ce53709c8b0c55b0))
* **dashboard:** curate snapshot API action errors ([#1981](https://github.com/The-Vibe-Company/armada/issues/1981)) ([469c2a3](https://github.com/The-Vibe-Company/armada/commit/469c2a36e4b265a8fc814c6abf46e879486e2656))
* **dashboard:** curate snapshot launch refusal guidance ([#1974](https://github.com/The-Vibe-Company/armada/issues/1974)) ([206d53e](https://github.com/The-Vibe-Company/armada/commit/206d53e42301b0890c7f2c4119e395964a4758fc))
* **dashboard:** curate tool action and connection diagnostics ([#1967](https://github.com/The-Vibe-Company/armada/issues/1967)) ([60bf771](https://github.com/The-Vibe-Company/armada/commit/60bf77172f60cafb69e00276271640e977d76e9a))
* **dashboard:** guide recovery from host action failures ([#1970](https://github.com/The-Vibe-Company/armada/issues/1970)) ([32a8ea8](https://github.com/The-Vibe-Company/armada/commit/32a8ea82c487c26c00e52504cbbe7359c54f879e))
* **dashboard:** make snapshot build status readable and recoverable ([#1979](https://github.com/The-Vibe-Company/armada/issues/1979)) ([c38da1c](https://github.com/The-Vibe-Company/armada/commit/c38da1c63486c531f6249b7530260b7196d14cdc))
* **routines:** isolate scheduling from stalled provider effects ([#1980](https://github.com/The-Vibe-Company/armada/issues/1980)) ([7a3a743](https://github.com/The-Vibe-Company/armada/commit/7a3a743b9ef15bfd0a62a7767267bb0a04a54da7))


### Performance Improvements

* **server:** expose bounded per-statement response timings ([#1977](https://github.com/The-Vibe-Company/armada/issues/1977)) ([927ff32](https://github.com/The-Vibe-Company/armada/commit/927ff32ed9cc2f24cb11342186603e72d81680f6))
* **server:** list goldens with one statement after auth ([#1983](https://github.com/The-Vibe-Company/armada/issues/1983)) ([312bd8c](https://github.com/The-Vibe-Company/armada/commit/312bd8c79bca9cb17401e9d71b8524431bf6ef5c))

## [2.37.0](https://github.com/The-Vibe-Company/armada/compare/v2.36.0...v2.37.0) (2026-11-14)


### Features

* **smoke:** prove Modal OpenCode MCP native execution ([#1956](https://github.com/The-Vibe-Company/armada/issues/1956)) ([121473a](https://github.com/The-Vibe-Company/armada/commit/121473ab60008dad58496f885a98448a728079f0))


### Bug Fixes

* **cli:** clarify sandbox list filters and paging help ([#1962](https://github.com/The-Vibe-Company/armada/issues/1962)) ([82bce7e](https://github.com/The-Vibe-Company/armada/commit/82bce7eec69ffe516f4043e4eac0c30e7a7896d2))
* **dashboard:** clarify incomplete host inventory and recovery ([#1950](https://github.com/The-Vibe-Company/armada/issues/1950)) ([09838bf](https://github.com/The-Vibe-Company/armada/commit/09838bf68ca88576e9988a989ec73265a0a11dee))
* **dashboard:** clarify unconfirmed sandbox lifecycle requests ([#1954](https://github.com/The-Vibe-Company/armada/issues/1954)) ([8628916](https://github.com/The-Vibe-Company/armada/commit/86289164d11a14828ddbcf51e1fedc03cce70afa))
* **dashboard:** curate invitation administration errors ([#1965](https://github.com/The-Vibe-Company/armada/issues/1965)) ([491fc95](https://github.com/The-Vibe-Company/armada/commit/491fc956023bcdec1065ea98081d6984a1564cbb))
* **dashboard:** curate skill key action errors ([#1964](https://github.com/The-Vibe-Company/armada/issues/1964)) ([01151ce](https://github.com/The-Vibe-Company/armada/commit/01151ce46a8091594140748ee79e8c11936eecd8))
* **dashboard:** curate template action and launch errors ([#1957](https://github.com/The-Vibe-Company/armada/issues/1957)) ([cc5bfc8](https://github.com/The-Vibe-Company/armada/commit/cc5bfc8d100595dece3c810d15a3d6a918d9c252))
* **dashboard:** curate variable action error guidance ([#1963](https://github.com/The-Vibe-Company/armada/issues/1963)) ([3164635](https://github.com/The-Vibe-Company/armada/commit/3164635678c7088d5f8c89de35afb582ba1bc903))
* **dashboard:** distinguish unknown and empty sandbox inventories ([#1955](https://github.com/The-Vibe-Company/armada/issues/1955)) ([1dfee15](https://github.com/The-Vibe-Company/armada/commit/1dfee15f104c9a65703aeaaadea3058001bebf8b))
* **dashboard:** guide recovery from unreadable invitations ([#1951](https://github.com/The-Vibe-Company/armada/issues/1951)) ([467993a](https://github.com/The-Vibe-Company/armada/commit/467993a401d35689d6771d501e3613bf4caf499f))
* **smoke:** prove controls on running turns and final steer output ([#1946](https://github.com/The-Vibe-Company/armada/issues/1946)) ([9d31f11](https://github.com/The-Vibe-Company/armada/commit/9d31f1130d6990f2aa5564e255546cb3768462c2))
* **usage:** persist Modal tunnel token reports before ACK ([#1943](https://github.com/The-Vibe-Company/armada/issues/1943)) ([4de16f8](https://github.com/The-Vibe-Company/armada/commit/4de16f8cddca21195454cc02e1768cda5e48d094))


### Performance Improvements

* **auth:** verify ES256 sessions locally with fresh authorization ([#1966](https://github.com/The-Vibe-Company/armada/issues/1966)) ([85d0aef](https://github.com/The-Vibe-Company/armada/commit/85d0aef638b405331a6b64c4308e83c136196e71))
* **dashboard:** overlap resource lists with template usage ([#1945](https://github.com/The-Vibe-Company/armada/issues/1945)) ([922063d](https://github.com/The-Vibe-Company/armada/commit/922063d1ffdff5f54638c1baea8956f3a2169d5a))
* **dashboard:** overlap template list and lookup reads ([#1942](https://github.com/The-Vibe-Company/armada/issues/1942)) ([1737966](https://github.com/The-Vibe-Company/armada/commit/1737966c9a9c45ac195ab410c8d7e84ec9531870))
* **dashboard:** revalidate cached Skills content in place ([#1947](https://github.com/The-Vibe-Company/armada/issues/1947)) ([82f8ca0](https://github.com/The-Vibe-Company/armada/commit/82f8ca0ff330a4ec1d18aa38184fa5d71c182862))
* **server:** avoid full tool catalogue setup for HTTP lists ([#1944](https://github.com/The-Vibe-Company/armada/issues/1944)) ([a28dbe6](https://github.com/The-Vibe-Company/armada/commit/a28dbe62c647e105d60b84190f3051ac43ba7fd9))
* **server:** overlap credential metadata reads per organization ([#1949](https://github.com/The-Vibe-Company/armada/issues/1949)) ([09aa0f0](https://github.com/The-Vibe-Company/armada/commit/09aa0f0cedee7b547d0e57149b3ccf624b3a3bd6))
* **server:** overlap own metadata with organization resolution ([#1958](https://github.com/The-Vibe-Company/armada/issues/1958)) ([c837cbe](https://github.com/The-Vibe-Company/armada/commit/c837cbe8181a17616a3374d4161a59263f9fc38b))

## [2.36.0](https://github.com/The-Vibe-Company/armada/compare/v2.35.2...v2.36.0) (2026-11-14)


### Features

* **accounts:** offer Morph account creation and model choice ([#1927](https://github.com/The-Vibe-Company/armada/issues/1927)) ([4daedd2](https://github.com/The-Vibe-Company/armada/commit/4daedd2c362f71ef7e62ff6e507b918813decae3))
* **core:** configure Morph accounts for Claude Code and Codex ([#1925](https://github.com/The-Vibe-Company/armada/issues/1925)) ([3a1fa97](https://github.com/The-Vibe-Company/armada/commit/3a1fa9756eeb5812629deabf0b0eaf29d5a01b20))
* **morph:** add parity rows, usage coverage and connection diagnostics ([#1931](https://github.com/The-Vibe-Company/armada/issues/1931)) ([552e0ac](https://github.com/The-Vibe-Company/armada/commit/552e0ac885956451649e5afa0d84c6683e0cfa55))


### Bug Fixes

* **cli:** clarify sandbox input command help ([#1932](https://github.com/The-Vibe-Company/armada/issues/1932)) ([eaaa17f](https://github.com/The-Vibe-Company/armada/commit/eaaa17fb3354c54fa971006d5be572cc31255c9b))
* **cli:** clarify sandbox lifetime and deletion help ([#1923](https://github.com/The-Vibe-Company/armada/issues/1923)) ([ba34f51](https://github.com/The-Vibe-Company/armada/commit/ba34f51e2cd702e02180d31e86c698592690fe51))
* **cli:** clarify sandbox observation command help ([#1926](https://github.com/The-Vibe-Company/armada/issues/1926)) ([19188d1](https://github.com/The-Vibe-Company/armada/commit/19188d193bc43f5a9915f168a339b0434cb82e9e))
* **cli:** clarify sandbox recovery command help ([#1920](https://github.com/The-Vibe-Company/armada/issues/1920)) ([2759494](https://github.com/The-Vibe-Company/armada/commit/2759494c6f37488543b49e2c73c1b6230a85dc71))
* **cli:** distinguish stop and interrupt help ([#1928](https://github.com/The-Vibe-Company/armada/issues/1928)) ([2cfaacf](https://github.com/The-Vibe-Company/armada/commit/2cfaacffc7c4afcd67c9df66d37b84c473343560))
* **dashboard:** direct cloud recovery to provider overview ([#1935](https://github.com/The-Vibe-Company/armada/issues/1935)) ([0959b8a](https://github.com/The-Vibe-Company/armada/commit/0959b8a15a129314a570d6ea97d14e385f759a47))
* **deploy:** migrate Railway settings to infrastructure as code ([#1940](https://github.com/The-Vibe-Company/armada/issues/1940)) ([6bf4b89](https://github.com/The-Vibe-Company/armada/commit/6bf4b8933fad8f1964159a9dc2d3988995bfc5e8))
* **runtime:** persist bounded idle eligibility evidence ([#1939](https://github.com/The-Vibe-Company/armada/issues/1939)) ([8d12dd8](https://github.com/The-Vibe-Company/armada/commit/8d12dd892428105b9f55bf9fd33ec1be3008902b))
* **runtime:** read checkpoint watermark without transcript bodies ([#1934](https://github.com/The-Vibe-Company/armada/issues/1934)) ([bc20613](https://github.com/The-Vibe-Company/armada/commit/bc206138823593d000fd19e64bc348a4b93c5d5a))


### Performance Improvements

* **dashboard:** overlap independent snapshot page reads ([#1921](https://github.com/The-Vibe-Company/armada/issues/1921)) ([4ac9e8d](https://github.com/The-Vibe-Company/armada/commit/4ac9e8df60713820815000688d02da16f22a3c18))
* **dashboard:** prefetch full sidebar destinations ([#1937](https://github.com/The-Vibe-Company/armada/issues/1937)) ([75deb08](https://github.com/The-Vibe-Company/armada/commit/75deb081e96f6e589a7e3949fddff62d5fe15ce1))
* **server:** measure SQL pool acquisition and query count ([#1929](https://github.com/The-Vibe-Company/armada/issues/1929)) ([c3a96ff](https://github.com/The-Vibe-Company/armada/commit/c3a96ffd8699a2b4e70359e1e771a12d962d7aeb))
* **server:** parallelize multi-org golden listing ([#1922](https://github.com/The-Vibe-Company/armada/issues/1922)) ([269ef7b](https://github.com/The-Vibe-Company/armada/commit/269ef7b1bcfdebff8e8a901e38cd7fb3cc272955))
* **server:** use unnamed queries for Supabase transaction pooling ([#1933](https://github.com/The-Vibe-Company/armada/issues/1933)) ([758aa86](https://github.com/The-Vibe-Company/armada/commit/758aa868f2b12eee69d711cd2fe3f787a525b0e3))

## [2.35.2](https://github.com/The-Vibe-Company/armada/compare/v2.35.1...v2.35.2) (2026-11-14)


### Bug Fixes

* **cli:** clarify MCP connection definition help ([#1912](https://github.com/The-Vibe-Company/armada/issues/1912)) ([e1b847c](https://github.com/The-Vibe-Company/armada/commit/e1b847c057033bd456deaca5246a55be6324cb97))
* **cli:** clarify MCP registry management help ([#1910](https://github.com/The-Vibe-Company/armada/issues/1910)) ([3e5caa4](https://github.com/The-Vibe-Company/armada/commit/3e5caa4d4222397680ba0d4b55199344ef364931))
* **cli:** clarify shell completion help ([#1914](https://github.com/The-Vibe-Company/armada/issues/1914)) ([5e9bdd3](https://github.com/The-Vibe-Company/armada/commit/5e9bdd36964c4f7606272e2926b3ee2f1d8b0b09))
* **cli:** provide focused doctor help ([#1917](https://github.com/The-Vibe-Company/armada/issues/1917)) ([b051a7b](https://github.com/The-Vibe-Company/armada/commit/b051a7bd8e48cd36eee51f3dacc458801d33a545))


### Performance Improvements

* **dashboard:** overlap sandbox enrichment with setup reads ([#1915](https://github.com/The-Vibe-Company/armada/issues/1915)) ([fa3dfbf](https://github.com/The-Vibe-Company/armada/commit/fa3dfbfac4676f11b219f6d2645e14df35bde0fa))
* **db:** index enabled and paused routine lists by organization ([#1913](https://github.com/The-Vibe-Company/armada/issues/1913)) ([8688dae](https://github.com/The-Vibe-Company/armada/commit/8688daee1e855dec0f79ab41cb060f75550133da))
* **db:** resolve organization list memberships once per statement ([#1909](https://github.com/The-Vibe-Company/armada/issues/1909)) ([b58b20c](https://github.com/The-Vibe-Company/armada/commit/b58b20cd467a384bf2466a5fc3fcb6e288407b81))
* **server:** expose SQL and total control request timing ([#1911](https://github.com/The-Vibe-Company/armada/issues/1911)) ([11afa66](https://github.com/The-Vibe-Company/armada/commit/11afa667e7e227c0fd8764461c54505645e3232e))

## [2.35.1](https://github.com/The-Vibe-Company/armada/compare/v2.35.0...v2.35.1) (2026-11-14)


### Bug Fixes

* **cli:** clarify MCP authorization command help ([#1907](https://github.com/The-Vibe-Company/armada/issues/1907)) ([75b3f45](https://github.com/The-Vibe-Company/armada/commit/75b3f4511474ff56f55b6fb91a9450caa024d604))

## [2.35.0](https://github.com/The-Vibe-Company/armada/compare/v2.34.0...v2.35.0) (2026-11-14)


### Features

* **cli:** define Docker host templates with flags ([#1867](https://github.com/The-Vibe-Company/armada/issues/1867)) ([07452dd](https://github.com/The-Vibe-Company/armada/commit/07452dd58c5ee491e8f56f22aeaa710fc779ba65))
* **docker:** adapt automatic capacity to available host resources ([#1839](https://github.com/The-Vibe-Company/armada/issues/1839)) ([14ed028](https://github.com/The-Vibe-Company/armada/commit/14ed028987a522855b109f82ecb280be88eaa098))
* **models:** test custom OpenCode connections on Modal ([#1891](https://github.com/The-Vibe-Company/armada/issues/1891)) ([f62d341](https://github.com/The-Vibe-Company/armada/commit/f62d341a50eeded0a011ee74ea329e642034caac))
* **otto:** answer typed waits in a web Your turn inbox ([#1872](https://github.com/The-Vibe-Company/armada/issues/1872)) ([6ec732f](https://github.com/The-Vibe-Company/armada/commit/6ec732fdadd458ec9fa59d59bdad9417f3c4d077))
* **otto:** choose and preflight an engine without launching ([#1842](https://github.com/The-Vibe-Company/armada/issues/1842)) ([ab7328c](https://github.com/The-Vibe-Company/armada/commit/ab7328c49fc34329044b59431f3825ec04176d75))
* **otto:** create and reopen private objective threads ([#1840](https://github.com/The-Vibe-Company/armada/issues/1840)) ([afa36a5](https://github.com/The-Vibe-Company/armada/commit/afa36a516c7f5e447e8eb9bec0b950f5846af82f))
* **otto:** inspect exact-head mechanical PR evidence ([#1843](https://github.com/The-Vibe-Company/armada/issues/1843)) ([4568e67](https://github.com/The-Vibe-Company/armada/commit/4568e671f1de44c4ce6d1fb68dc36ea4b30f010a))
* **otto:** observe connected repositories independently ([#1841](https://github.com/The-Vibe-Company/armada/issues/1841)) ([d8db3a7](https://github.com/The-Vibe-Company/armada/commit/d8db3a7edddcafca82367e0ad689b942f78d4af5))
* **otto:** publish internal ticket dependency graphs ([#1871](https://github.com/The-Vibe-Company/armada/issues/1871)) ([201a816](https://github.com/The-Vibe-Company/armada/commit/201a8161127664430e4551a5cd9dcede834aee8c))
* **otto:** run durable adaptive interviews with the selected engine ([#1873](https://github.com/The-Vibe-Company/armada/issues/1873)) ([a3c00d0](https://github.com/The-Vibe-Company/armada/commit/a3c00d011d9a7f70e78994d6ed14f73f62ede120))
* **smoke:** prove native MCP canary tool execution ([#1896](https://github.com/The-Vibe-Company/armada/issues/1896)) ([641adde](https://github.com/The-Vibe-Company/armada/commit/641adde9402285e6386d01c9e56d16840759fc58))
* **smoke:** prove readable variable delivery without exposing values ([#1783](https://github.com/The-Vibe-Company/armada/issues/1783)) ([ea6a760](https://github.com/The-Vibe-Company/armada/commit/ea6a7606c576f0185ed82636faf3ed379c455c3a))
* **smoke:** prove subscription inference across resume ([#1901](https://github.com/The-Vibe-Company/armada/issues/1901)) ([337357f](https://github.com/The-Vibe-Company/armada/commit/337357f944649d9f852c71fcc01b2409e31e0d17))
* **smoke:** prove template-pinned skill content delivery ([#1875](https://github.com/The-Vibe-Company/armada/issues/1875)) ([4c2a81f](https://github.com/The-Vibe-Company/armada/commit/4c2a81f7326444a9dbf59867bee8330031d8c458))
* **templates:** bind Docker templates to host-local snapshots ([#1876](https://github.com/The-Vibe-Company/armada/issues/1876)) ([3070471](https://github.com/The-Vibe-Company/armada/commit/3070471775af6acb03e4094c1fc45dfe0feee727))


### Bug Fixes

* **accounts:** resolve defaults for Armada-access parent launches ([#1862](https://github.com/The-Vibe-Company/armada/issues/1862)) ([d7169a3](https://github.com/The-Vibe-Company/armada/commit/d7169a3984ceec8844b7144f314dcba52885e5bd))
* **cli:** add focused Docker snapshot help ([#1865](https://github.com/The-Vibe-Company/armada/issues/1865)) ([edeb6ea](https://github.com/The-Vibe-Company/armada/commit/edeb6eac5279f5793c48e5126b530655a4493006))
* **cli:** add focused snapshot build help ([#1846](https://github.com/The-Vibe-Company/armada/issues/1846)) ([85f183c](https://github.com/The-Vibe-Company/armada/commit/85f183cd6f53b9dadb24249ae029820796dc8814))
* **cli:** add focused snapshot catalog help ([#1854](https://github.com/The-Vibe-Company/armada/issues/1854)) ([bcba49f](https://github.com/The-Vibe-Company/armada/commit/bcba49f5d8b92ae5de46cefa602ef1d165f0dcd6))
* **cli:** add focused snapshot maintenance help ([#1857](https://github.com/The-Vibe-Company/armada/issues/1857)) ([4dfe6f3](https://github.com/The-Vibe-Company/armada/commit/4dfe6f382b1d6eaf06fc9133baa51e91e06024cf))
* **cli:** clarify account and session logout help ([#1902](https://github.com/The-Vibe-Company/armada/issues/1902)) ([171ac87](https://github.com/The-Vibe-Company/armada/commit/171ac8726e73e45fd4b361dcd323696e9f31e363))
* **cli:** clarify connection discovery and test help ([#1879](https://github.com/The-Vibe-Company/armada/issues/1879)) ([d2e3696](https://github.com/The-Vibe-Company/armada/commit/d2e36960ac08a2ad2455c62426d354be3b4a1f61))
* **cli:** clarify credential account management help ([#1866](https://github.com/The-Vibe-Company/armada/issues/1866)) ([f23d451](https://github.com/The-Vibe-Company/armada/commit/f23d451dae0b608d52f9f005aab1e3c2e16ce493))
* **cli:** clarify Docker host management help ([#1903](https://github.com/The-Vibe-Company/armada/issues/1903)) ([2fd1d71](https://github.com/The-Vibe-Company/armada/commit/2fd1d7152f8ec8296791208a1f5c93b387d003f9))
* **cli:** clarify GitHub authorization command help ([#1898](https://github.com/The-Vibe-Company/armada/issues/1898)) ([232157f](https://github.com/The-Vibe-Company/armada/commit/232157f9292fb349d2a90fd418016d8d477ba541))
* **cli:** clarify GitHub maintenance command help ([#1897](https://github.com/The-Vibe-Company/armada/issues/1897)) ([d239dde](https://github.com/The-Vibe-Company/armada/commit/d239dde228ba8db84e14e2dec7afa098c5718b1e))
* **cli:** clarify MCP read command help ([#1904](https://github.com/The-Vibe-Company/armada/issues/1904)) ([798d8ab](https://github.com/The-Vibe-Company/armada/commit/798d8ab7b37dcdb44828067d8f24fdbe25e01648))
* **cli:** clarify native credential login and import help ([#1877](https://github.com/The-Vibe-Company/armada/issues/1877)) ([86d85ca](https://github.com/The-Vibe-Company/armada/commit/86d85ca5585ba3ccbee19303950069a5202ca2e5))
* **cli:** clarify organization invitation help ([#1893](https://github.com/The-Vibe-Company/armada/issues/1893)) ([5e9beec](https://github.com/The-Vibe-Company/armada/commit/5e9beecfd2bb92527a1ad21beffca23a855389c2))
* **cli:** clarify organization member command help ([#1889](https://github.com/The-Vibe-Company/armada/issues/1889)) ([119c8d7](https://github.com/The-Vibe-Company/armada/commit/119c8d7ff6007c147e7044d10754971850dd0c0d))
* **cli:** clarify organization selection help ([#1887](https://github.com/The-Vibe-Company/armada/issues/1887)) ([39e421e](https://github.com/The-Vibe-Company/armada/commit/39e421e2a6cb35ec7deb8e3d6c87744e401e2408))
* **cli:** clarify provider onboarding help ([#1894](https://github.com/The-Vibe-Company/armada/issues/1894)) ([8a9c7e9](https://github.com/The-Vibe-Company/armada/commit/8a9c7e9bb7651ba13ebdb66bd1bbddb70bb9b5be))
* **cli:** clarify service token command help ([#1895](https://github.com/The-Vibe-Company/armada/issues/1895)) ([bf541db](https://github.com/The-Vibe-Company/armada/commit/bf541db135eb034b814606fe72c1e66cb0f28a76))
* **cli:** clarify snapshot create and update help ([#1861](https://github.com/The-Vibe-Company/armada/issues/1861)) ([949ce26](https://github.com/The-Vibe-Company/armada/commit/949ce26073f631994abb928ad492753fa445a9c7))
* **dashboard:** clarify model connection availability ([#1868](https://github.com/The-Vibe-Company/armada/issues/1868)) ([83c87cb](https://github.com/The-Vibe-Company/armada/commit/83c87cb8d3a97fbe3879b7995e5750e67b1c0e35))
* **dashboard:** explain provider limits at snapshot launch ([#1874](https://github.com/The-Vibe-Company/armada/issues/1874)) ([70ffe16](https://github.com/The-Vibe-Company/armada/commit/70ffe161da736fd394affd644f11bd919eb7a916))
* **docker-host:** bound TTL sweeps to active generations ([#1810](https://github.com/The-Vibe-Company/armada/issues/1810)) ([3ca7675](https://github.com/The-Vibe-Company/armada/commit/3ca7675e49141d15e296ed7eba0fc37c56af983c))
* **docker:** clarify repository-scoped GitHub launch diagnostics ([#1864](https://github.com/The-Vibe-Company/armada/issues/1864)) ([c0bc6e8](https://github.com/The-Vibe-Company/armada/commit/c0bc6e8eaefc081b611a3c04a253540d5f362023))
* **docker:** preserve provider identity on skill runtime refusals ([#1869](https://github.com/The-Vibe-Company/armada/issues/1869)) ([623e8fa](https://github.com/The-Vibe-Company/armada/commit/623e8fa287d71d0d58f004fb31e62b23a6a2b959))
* **models:** test standard API-key connections in the runtime ([#1883](https://github.com/The-Vibe-Company/armada/issues/1883)) ([b436bca](https://github.com/The-Vibe-Company/armada/commit/b436bca87bd52b9d40a83b5eba7a2873b9eb7a1d))
* **otto:** bind evidence reads to every configured repository ([#1853](https://github.com/The-Vibe-Company/armada/issues/1853)) ([c522151](https://github.com/The-Vibe-Company/armada/commit/c52215153a71c6958b9b7c4dddd6fe345047df0a))
* **otto:** derive ticket readiness from proof and record graph publication ([#1878](https://github.com/The-Vibe-Company/armada/issues/1878)) ([be31d0b](https://github.com/The-Vibe-Company/armada/commit/be31d0bac2d8897deb1b789d48b484d092694315))
* **smoke:** use publishable readable canary keys ([#1884](https://github.com/The-Vibe-Company/armada/issues/1884)) ([950a21e](https://github.com/The-Vibe-Company/armada/commit/950a21ef9e2a031a22d0fdad6985fdd14c342c54))


### Performance Improvements

* **auth:** reduce bearer verification to one SQL round trip ([#1886](https://github.com/The-Vibe-Company/armada/issues/1886)) ([64825c7](https://github.com/The-Vibe-Company/armada/commit/64825c77f62bea083c0eb13c290969eb27f3fb21))
* **dashboard:** stream navigation feedback across app sections ([#1885](https://github.com/The-Vibe-Company/armada/issues/1885)) ([f37e319](https://github.com/The-Vibe-Company/armada/commit/f37e31987fe7042eebcc7febf1698a8327a33d23))
* **db:** collapse sandbox metadata membership lookups ([#1888](https://github.com/The-Vibe-Company/armada/issues/1888)) ([0d3650c](https://github.com/The-Vibe-Company/armada/commit/0d3650c54c3878b31d52e34591dea5b587ebb676))
* **db:** evaluate golden read memberships per statement ([#1892](https://github.com/The-Vibe-Company/armada/issues/1892)) ([9d26e81](https://github.com/The-Vibe-Company/armada/commit/9d26e8126912704d41b31750035dcbfe9db9a267))

## [2.34.0](https://github.com/The-Vibe-Company/armada/compare/v2.33.0...v2.34.0) (2026-11-14)


### Features

* **modal:** finish empty lifecycle and prepare ordinary runtime routing ([#1776](https://github.com/The-Vibe-Company/armada/issues/1776)) ([78b439e](https://github.com/The-Vibe-Company/armada/commit/78b439e5b7671e8ee74a7eec7d1d10239ac9a943))


### Bug Fixes

* **boat:** accept unchanged runtime follow-up settings ([#1802](https://github.com/The-Vibe-Company/armada/issues/1802)) ([c17d0f7](https://github.com/The-Vibe-Company/armada/commit/c17d0f7b4ce6bd1b424265ff36c997b7fb432ded))
* **cli:** clarify snapshot size-policy help ([#1809](https://github.com/The-Vibe-Company/armada/issues/1809)) ([267493e](https://github.com/The-Vibe-Company/armada/commit/267493ef24a7f4fdd0efd800683f6fce69e27e79))
* **core:** authorize private repository refresh during launch ([#1800](https://github.com/The-Vibe-Company/armada/issues/1800)) ([5cb346e](https://github.com/The-Vibe-Company/armada/commit/5cb346edbeb03f704e734fd788a85d021b93f0eb))
* **core:** prevent partial credential disclosure during redaction ([#1812](https://github.com/The-Vibe-Company/armada/issues/1812)) ([8459502](https://github.com/The-Vibe-Company/armada/commit/845950211941022ca01268790c0e7b43c9138ae5))
* **docker-host:** bound durable receipt history and reserve cleanup capacity ([#1814](https://github.com/The-Vibe-Company/armada/issues/1814)) ([1c2310e](https://github.com/The-Vibe-Company/armada/commit/1c2310e9a0fa88e6281a5051234665c5f49f8d85))
* **mcp:** pin launch receipt allocation authority ([#1813](https://github.com/The-Vibe-Company/armada/issues/1813)) ([0e59564](https://github.com/The-Vibe-Company/armada/commit/0e595649cf061d06654fad39025a4427e4b48129))
* **runtime:** query prompt journal by primary key ([#1838](https://github.com/The-Vibe-Company/armada/issues/1838)) ([0c8772a](https://github.com/The-Vibe-Company/armada/commit/0c8772a9c9d6534eba2ef4a50f2cecfb350c47a3))

## [2.33.0](https://github.com/The-Vibe-Company/armada/compare/v2.32.0...v2.33.0) (2026-11-14)


### Features

* **cli:** expose snapshot commands with silent golden alias ([#1777](https://github.com/The-Vibe-Company/armada/issues/1777)) ([423d3a8](https://github.com/The-Vibe-Company/armada/commit/423d3a8ccdd27e015ccc31760b5abadeb3a6381a))
* **dashboard:** use snapshot naming and route ([#1774](https://github.com/The-Vibe-Company/armada/issues/1774)) ([be4cb83](https://github.com/The-Vibe-Company/armada/commit/be4cb83b77066a61c4ee0599e05956e789aefd71))
* **docker:** bound container resources and report host hardware ([#1775](https://github.com/The-Vibe-Company/armada/issues/1775)) ([97fb449](https://github.com/The-Vibe-Company/armada/commit/97fb449b9a52f870dc0341165746b013f5012cf1))
* **docker:** configure owner resource limits across CLI and dashboard ([#1784](https://github.com/The-Vibe-Company/armada/issues/1784)) ([8546dfa](https://github.com/The-Vibe-Company/armada/commit/8546dfa6bf0e175cb394b28ea7f30adc224cce04))
* **docker:** enforce automatic host capacity on launch and wake ([#1779](https://github.com/The-Vibe-Company/armada/issues/1779)) ([0ad52a8](https://github.com/The-Vibe-Company/armada/commit/0ad52a88c6ce37c495b3db54e40f51ccf546c40d))
* **docker:** show host hardware and sandbox capacity ([#1781](https://github.com/The-Vibe-Company/armada/issues/1781)) ([0e8a1c2](https://github.com/The-Vibe-Company/armada/commit/0e8a1c217d209836a15afa7eafe677978a0f2c8b))


### Bug Fixes

* **ci:** bound shard one base fetches ([#1798](https://github.com/The-Vibe-Company/armada/issues/1798)) ([ce7b08c](https://github.com/The-Vibe-Company/armada/commit/ce7b08ca6e698f301e71ba64290ed27afb37e1ff))
* **cli:** show nested onboarding help before login ([#1770](https://github.com/The-Vibe-Company/armada/issues/1770)) ([56b73b8](https://github.com/The-Vibe-Company/armada/commit/56b73b85a200d8ed427cae8382e2f4d24bf94c6d))
* **modal:** make admission contention proof deterministic ([#1795](https://github.com/The-Vibe-Company/armada/issues/1795)) ([4ff7ab0](https://github.com/The-Vibe-Company/armada/commit/4ff7ab0a5133d0b9fce50755ef63734826e4b692))
* **smoke:** prevent ordered cleanup waves from starving children ([#1793](https://github.com/The-Vibe-Company/armada/issues/1793)) ([b35fe88](https://github.com/The-Vibe-Company/armada/commit/b35fe8849e8a7633d6cb9305a7b6e8148e8ae6b2))

## [2.32.0](https://github.com/The-Vibe-Company/armada/compare/v2.31.0...v2.32.0) (2026-11-14)


### Features

* **boat:** deliver frozen runtime readable variables ([#1760](https://github.com/The-Vibe-Company/armada/issues/1760)) ([06e9f4e](https://github.com/The-Vibe-Company/armada/commit/06e9f4e56da5285be8d79a29b03ef221e079cdc0))
* **cli:** isolate named login profiles and server selection ([#1750](https://github.com/The-Vibe-Company/armada/issues/1750)) ([e98aded](https://github.com/The-Vibe-Company/armada/commit/e98adedd0d22147d96530306a45e40892bd483d1))
* **golden:** find active rebuilds without an admission receipt ([#1747](https://github.com/The-Vibe-Company/armada/issues/1747)) ([3d7e02a](https://github.com/The-Vibe-Company/armada/commit/3d7e02aeadb54f7cb6af241d69ffa9f9cfee03b9))
* **golden:** support explicit per-repository shallow history ([#1761](https://github.com/The-Vibe-Company/armada/issues/1761)) ([030c66a](https://github.com/The-Vibe-Company/armada/commit/030c66a94aa1f994969b1f753e5ad1d66d34487c))
* **modal:** support promptless launch and durable first send ([#1753](https://github.com/The-Vibe-Company/armada/issues/1753)) ([0d4e1f7](https://github.com/The-Vibe-Company/armada/commit/0d4e1f79791b6b755269285d4f01fcbd230106a9))
* **modal:** support promptless pinned template launches ([#1758](https://github.com/The-Vibe-Company/armada/issues/1758)) ([2fe2e81](https://github.com/The-Vibe-Company/armada/commit/2fe2e8161fc4de9202e2b76815f5f6cff13d0690))
* **smoke:** observe natural idle pause and ordinary-send wake ([#1715](https://github.com/The-Vibe-Company/armada/issues/1715)) ([b161259](https://github.com/The-Vibe-Company/armada/commit/b1612592d484eda6a66a96be6c68f6912896f6f0))
* **smoke:** print per-feature account and cost details ([#1702](https://github.com/The-Vibe-Company/armada/issues/1702)) ([5bffe25](https://github.com/The-Vibe-Company/armada/commit/5bffe2591d7fd00a46680d357548ddea895e7532))
* **smoke:** prove configured template revision launches ([#1724](https://github.com/The-Vibe-Company/armada/issues/1724)) ([d9e022b](https://github.com/The-Vibe-Company/armada/commit/d9e022b7a67e28945409b14f512cfe3c3c2e5493))
* **smoke:** prove launch from provider golden snapshots ([#1720](https://github.com/The-Vibe-Company/armada/issues/1720)) ([646f02c](https://github.com/The-Vibe-Company/armada/commit/646f02c50d5b6ed08395f8112880b26f9e82eadd))
* **smoke:** prove scheduled routine initial execution ([#1752](https://github.com/The-Vibe-Company/armada/issues/1752)) ([39fcf5c](https://github.com/The-Vibe-Company/armada/commit/39fcf5caf638cd677ff9103c881f1a32d3aa1a3e))


### Bug Fixes

* **cli:** explain org-scoped token UUID retries ([#1736](https://github.com/The-Vibe-Company/armada/issues/1736)) ([4e5dc41](https://github.com/The-Vibe-Company/armada/commit/4e5dc41e34305c94b0f19f9649b05fab5ece8123))
* **cli:** make status recorded by default with live opt-in ([#1738](https://github.com/The-Vibe-Company/armada/issues/1738)) ([d1867ff](https://github.com/The-Vibe-Company/armada/commit/d1867ff12dbfe26972fd8569db8161d4f859860d))
* **cli:** prompt for credentials without terminal echo ([#1730](https://github.com/The-Vibe-Company/armada/issues/1730)) ([6ca5eb8](https://github.com/The-Vibe-Company/armada/commit/6ca5eb8937c1a44b828378497477ce3b9b5ba613))
* **cli:** require consent for golden config replacement ([#1740](https://github.com/The-Vibe-Company/armada/issues/1740)) ([6c20368](https://github.com/The-Vibe-Company/armada/commit/6c20368e7b803ad4f819126eb293b8e274a1b136))
* **cli:** resolve golden removal names without guessing ([#1759](https://github.com/The-Vibe-Company/armada/issues/1759)) ([b6eaa54](https://github.com/The-Vibe-Company/armada/commit/b6eaa54b1dc68d59c735c957d1c1390c50acd4f1))
* **core:** preserve golden operation admission cause ([#1717](https://github.com/The-Vibe-Company/armada/issues/1717)) ([08e822f](https://github.com/The-Vibe-Company/armada/commit/08e822f2550bd9f3a72cd81986c8793c6a399801))
* **dashboard:** clarify snapshot recovery states ([#1746](https://github.com/The-Vibe-Company/armada/issues/1746)) ([2f589e0](https://github.com/The-Vibe-Company/armada/commit/2f589e07e40bd63711ce9c75b090194d2487d55e))
* **github:** distinguish caller connection from runtime delivery failures ([#1749](https://github.com/The-Vibe-Company/armada/issues/1749)) ([e29072c](https://github.com/The-Vibe-Company/armada/commit/e29072c2315f571412fa52555f190c9fc9522387))
* **golden:** report safe secret scan locations and history evidence ([#1757](https://github.com/The-Vibe-Company/armada/issues/1757)) ([da06b25](https://github.com/The-Vibe-Company/armada/commit/da06b25dda4f47e573c454dc1461ef19430e9e72))
* **lifecycle:** isolate stalled provider recovery capacity ([#1764](https://github.com/The-Vibe-Company/armada/issues/1764)) ([9a9a892](https://github.com/The-Vibe-Company/armada/commit/9a9a892c7790d552941852135244d432816300ef))
* **lint:** eliminate baseline warning and info noise ([#1763](https://github.com/The-Vibe-Company/armada/issues/1763)) ([afd6ee2](https://github.com/The-Vibe-Company/armada/commit/afd6ee21c285ce34d894ec05bdb87d021c0823f0))
* **mcp:** add durable ordinary launch idempotency receipts ([#1748](https://github.com/The-Vibe-Company/armada/issues/1748)) ([f01e58c](https://github.com/The-Vibe-Company/armada/commit/f01e58c0b15b4272db16e2df32d688fb0ce0aa79))
* **runtime:** batch event archive queries under sandbox fence ([#1762](https://github.com/The-Vibe-Company/armada/issues/1762)) ([22476c4](https://github.com/The-Vibe-Company/armada/commit/22476c43aa6ba0e13f368816e8414065e8724881))
* **runtime:** bound command bodies before buffering ([#1756](https://github.com/The-Vibe-Company/armada/issues/1756)) ([388b4e5](https://github.com/The-Vibe-Company/armada/commit/388b4e56fbf96901afb18d00b9e7fd565d82417d))
* **runtime:** retain managed GitHub tools in login shells ([#1754](https://github.com/The-Vibe-Company/armada/issues/1754)) ([c19f1ea](https://github.com/The-Vibe-Company/armada/commit/c19f1ea3483f1499c176fa0683703f35d6f92881))

## [2.31.0](https://github.com/The-Vibe-Company/armada/compare/v2.30.0...v2.31.0) (2026-11-14)


### Features

* **golden:** append repositories safely and explain CLI refusals ([#1705](https://github.com/The-Vibe-Company/armada/issues/1705)) ([f30c7bb](https://github.com/The-Vibe-Company/armada/commit/f30c7bbdfc2e7d0b958a6b11b0eed08471ec8db0))
* **smoke:** prove configured harness parity with real turns ([#1712](https://github.com/The-Vibe-Company/armada/issues/1712)) ([f681c90](https://github.com/The-Vibe-Company/armada/commit/f681c905a709484d426ae8e14519b4f57802b737))
* **smoke:** prove steer and interrupt turn outcomes ([#1714](https://github.com/The-Vibe-Company/armada/issues/1714)) ([dc2b343](https://github.com/The-Vibe-Company/armada/commit/dc2b343bbff6f9f97b1fe26ad6c6788faaa6bf97))


### Bug Fixes

* **cli:** diagnose and preserve native Codex device login ([#1708](https://github.com/The-Vibe-Company/armada/issues/1708)) ([0306a6f](https://github.com/The-Vibe-Company/armada/commit/0306a6f3bc9e9fb597dbc18f4d71785dee84473d))
* **core:** expire unstarted queued golden builds safely ([#1701](https://github.com/The-Vibe-Company/armada/issues/1701)) ([76500cb](https://github.com/The-Vibe-Company/armada/commit/76500cb3e7c763ad2ab2909badea163632e10578))
* **golden:** accept Git authentication challenges and preserve clone reasons ([#1706](https://github.com/The-Vibe-Company/armada/issues/1706)) ([214d9f2](https://github.com/The-Vibe-Company/armada/commit/214d9f2323e9537f064e72914ce20c6738af0c68))
* **golden:** release expired pre-builder authorization reservations ([#1709](https://github.com/The-Vibe-Company/armada/issues/1709)) ([78ca13d](https://github.com/The-Vibe-Company/armada/commit/78ca13d392122a7f6928f1bc19467cf6817914c8))
* **golden:** scope checkout credentials per GitHub installation ([#1713](https://github.com/The-Vibe-Company/armada/issues/1713)) ([9276e7f](https://github.com/The-Vibe-Company/armada/commit/9276e7f388a49370b4e012e993620f4ede32c8f9))
* **usage:** classify subscription costs in parity receipts ([#1710](https://github.com/The-Vibe-Company/armada/issues/1710)) ([10018e9](https://github.com/The-Vibe-Company/armada/commit/10018e9b65e1835df4627d29efa7e9d0fb8e7c07))

## [2.30.0](https://github.com/The-Vibe-Company/armada/compare/v2.29.0...v2.30.0) (2026-11-14)


### Features

* **accounts:** show billing identity and safely switch retained runtimes ([#1635](https://github.com/The-Vibe-Company/armada/issues/1635)) ([a3510cc](https://github.com/The-Vibe-Company/armada/commit/a3510ccd8647c837c1ecc6f065a5786402097857))
* **cli:** connect accounts with shared provider presets ([#1622](https://github.com/The-Vibe-Company/armada/issues/1622)) ([b5bbce5](https://github.com/The-Vibe-Company/armada/commit/b5bbce5245653bbc6a21f3004c0f0e5c4302e365))
* **cli:** show GitHub connection and repository scope in doctor ([#1658](https://github.com/The-Vibe-Company/armada/issues/1658)) ([4a6f70d](https://github.com/The-Vibe-Company/armada/commit/4a6f70db70e60ed40094ae95948f49a65f6a9e88))
* **docker:** accept queued prompts during sandbox startup ([#1682](https://github.com/The-Vibe-Company/armada/issues/1682)) ([a9b72e5](https://github.com/The-Vibe-Company/armada/commit/a9b72e5d9dec1a2e55b57b5d3326c00990dcc26d))
* **golden:** cancel owned queued builds from CLI and dashboard ([#1703](https://github.com/The-Vibe-Company/armada/issues/1703)) ([700866b](https://github.com/The-Vibe-Company/armada/commit/700866b388e3dac78020d34f73a2c608f6a8d535))
* **lifecycle:** pause idle native sandboxes safely ([#1605](https://github.com/The-Vibe-Company/armada/issues/1605)) ([fb18933](https://github.com/The-Vibe-Company/armada/commit/fb18933bafb45864aef5022f7ab02b70696e84f6))
* **modal:** admit Claude through the common runtime ([#1665](https://github.com/The-Vibe-Company/armada/issues/1665)) ([2d3c260](https://github.com/The-Vibe-Company/armada/commit/2d3c260a68fdc827386505e1e2737f4d5ab2d64d))
* **modal:** admit OpenCode through the common runtime ([#1670](https://github.com/The-Vibe-Company/armada/issues/1670)) ([b06a3c8](https://github.com/The-Vibe-Company/armada/commit/b06a3c869f7e7cd57fd491d160b319047588a1f0))
* **modal:** prepare workspaces through enrolled runtime commands ([#1669](https://github.com/The-Vibe-Company/armada/issues/1669)) ([f3b5ee5](https://github.com/The-Vibe-Company/armada/commit/f3b5ee561cfd4fcd4d8c6b842274a143f1a9c6cf))
* **modal:** route enrolled runtime control operations ([#1663](https://github.com/The-Vibe-Company/armada/issues/1663)) ([bd8933b](https://github.com/The-Vibe-Company/armada/commit/bd8933b22d086f94af99bc8bf87931fba50e7e41))
* **modal:** share runtime subscription account ownership ([#1667](https://github.com/The-Vibe-Company/armada/issues/1667)) ([870b0c9](https://github.com/The-Vibe-Company/armada/commit/870b0c90d1296d66f2bf7ddb172d3da8b3227a9b))
* **opencode:** support native Anthropic Messages accounts ([#1614](https://github.com/The-Vibe-Company/armada/issues/1614)) ([cd0136f](https://github.com/The-Vibe-Company/armada/commit/cd0136f3f97e615a3bb63e452cb56f28546ccb47))
* **opencode:** support native Azure v1 accounts ([#1616](https://github.com/The-Vibe-Company/armada/issues/1616)) ([63077ca](https://github.com/The-Vibe-Company/armada/commit/63077caf9ade63289fbfcdce215c68b15f1b996c))
* **opencode:** support native OpenAI Responses accounts ([#1625](https://github.com/The-Vibe-Company/armada/issues/1625)) ([c0f8d26](https://github.com/The-Vibe-Company/armada/commit/c0f8d26b851914d81fa86f3fecda1bd70bfdcf81))
* **runtime:** support idle Boat launch and first send ([#1621](https://github.com/The-Vibe-Company/armada/issues/1621)) ([30260f9](https://github.com/The-Vibe-Company/armada/commit/30260f900090319fdf680e90737a6bc4f771d5a8))
* **server:** expose the applied idle-pause delay ([#1607](https://github.com/The-Vibe-Company/armada/issues/1607)) ([2aa814c](https://github.com/The-Vibe-Company/armada/commit/2aa814c5347f7d9e5ae66510ef6757806f3e823f))
* **smoke:** opt in to coordinator production Boat parity ([#1609](https://github.com/The-Vibe-Company/armada/issues/1609)) ([8354755](https://github.com/The-Vibe-Company/armada/commit/83547559ef8bdcef0680e541d495da6590c78529))
* **smoke:** probe GitHub clone and push authorization parity ([#1617](https://github.com/The-Vibe-Company/armada/issues/1617)) ([6bf16f7](https://github.com/The-Vibe-Company/armada/commit/6bf16f7b93bdb7f96c517c3af7b436cf2fe60c4e))


### Bug Fixes

* **accounts:** validate Azure deployments before saving ([#1700](https://github.com/The-Vibe-Company/armada/issues/1700)) ([9048a54](https://github.com/The-Vibe-Company/armada/commit/9048a5433bd3060ca3f87e652615e0bdf6527259))
* **boat:** retain mutable events across forward log cursors ([#1629](https://github.com/The-Vibe-Company/armada/issues/1629)) ([3573090](https://github.com/The-Vibe-Company/armada/commit/357309087623dc9b8f814254400d70438379c54f))
* **clients:** preserve send identity across runtime wake ([#1584](https://github.com/The-Vibe-Company/armada/issues/1584)) ([a190bea](https://github.com/The-Vibe-Company/armada/commit/a190beac6fe8ac6308195affc1142856a50ba849))
* **cli:** flag host daemon version skew in doctor ([#1661](https://github.com/The-Vibe-Company/armada/issues/1661)) ([ae78dc4](https://github.com/The-Vibe-Company/armada/commit/ae78dc421a41ed803d028f9c7eed832bd1810672))
* **core:** distinguish Boat golden rebuild admission blockers ([#1696](https://github.com/The-Vibe-Company/armada/issues/1696)) ([3fa897f](https://github.com/The-Vibe-Company/armada/commit/3fa897fa7111a2a12c8737dd5b3b4cadaf392980))
* **dashboard:** clarify Models fallback states ([#1642](https://github.com/The-Vibe-Company/armada/issues/1642)) ([9f3a2f3](https://github.com/The-Vibe-Company/armada/commit/9f3a2f3f38bef78a65e4cdf46115ba45aac088da))
* **dashboard:** clarify provider choices and hide setup ghosts ([#1699](https://github.com/The-Vibe-Company/armada/issues/1699)) ([c3c0727](https://github.com/The-Vibe-Company/armada/commit/c3c0727f931b100310377bf73606de1953ea2c48))
* **dashboard:** clarify Skills setup and read recovery ([#1659](https://github.com/The-Vibe-Company/armada/issues/1659)) ([843c0b6](https://github.com/The-Vibe-Company/armada/commit/843c0b6a1554395e2bf38c51f3b21ffc4e689b3f))
* **dashboard:** clarify Templates fallback and recovery states ([#1680](https://github.com/The-Vibe-Company/armada/issues/1680)) ([32240d5](https://github.com/The-Vibe-Company/armada/commit/32240d5b1b4b2e28ca42566f2b8bbc1ea34974e0))
* **dashboard:** clarify Tools read and recovery states ([#1644](https://github.com/The-Vibe-Company/armada/issues/1644)) ([9257fa0](https://github.com/The-Vibe-Company/armada/commit/9257fa0db278688772e7cf0ef03d2e6d6417d829))
* **dashboard:** clarify Variables recovery and delivery limits ([#1649](https://github.com/The-Vibe-Company/armada/issues/1649)) ([dcb7993](https://github.com/The-Vibe-Company/armada/commit/dcb7993af6e302514076e3b1aa6d3aab441950ec))
* **dashboard:** explain sandbox pause and pinned account kind ([#1697](https://github.com/The-Vibe-Company/armada/issues/1697)) ([ab2b33a](https://github.com/The-Vibe-Company/armada/commit/ab2b33aff4c76dab89787c00d84505a8044e2230))
* **dashboard:** give opaque sandbox IDs readable list names ([#1636](https://github.com/The-Vibe-Company/armada/issues/1636)) ([33c58b5](https://github.com/The-Vibe-Company/armada/commit/33c58b50abaa13866adc560a101eb0270f318adb))
* **dashboard:** guide Routines recovery and template setup ([#1686](https://github.com/The-Vibe-Company/armada/issues/1686)) ([f3fa3fd](https://github.com/The-Vibe-Company/armada/commit/f3fa3fd16a7d122446273df361cb3bbf88d1699d))
* **dashboard:** name Docker hosts in the sandbox list ([#1631](https://github.com/The-Vibe-Company/armada/issues/1631)) ([6562212](https://github.com/The-Vibe-Company/armada/commit/6562212b4b0b65948588fb9d37516e3af9dc206a))
* **dashboard:** share the launch surface across providers ([#1641](https://github.com/The-Vibe-Company/armada/issues/1641)) ([fdf64ae](https://github.com/The-Vibe-Company/armada/commit/fdf64ae8b5ebfade4fcaab3dbaf81f5b103864b2))
* **dashboard:** shorten model-account provider selection ([#1624](https://github.com/The-Vibe-Company/armada/issues/1624)) ([ae95a77](https://github.com/The-Vibe-Company/armada/commit/ae95a7714ec6113a89a5f207199f99f6dba4aa5a))
* **dashboard:** show cloud accounts and machines together ([#1619](https://github.com/The-Vibe-Company/armada/issues/1619)) ([8421f7a](https://github.com/The-Vibe-Company/armada/commit/8421f7ab18ba9964df60629844977a3881ae204e))
* **deploy:** require Railway tokens and coalesce pending staging ([#1623](https://github.com/The-Vibe-Company/armada/issues/1623)) ([1184ddf](https://github.com/The-Vibe-Company/armada/commit/1184ddfd360aa7c7d99a8ab57294bd61608e8614))
* **devx:** wait for paused sandbox wake when sending ([#1666](https://github.com/The-Vibe-Company/armada/issues/1666)) ([0349455](https://github.com/The-Vibe-Company/armada/commit/034945520054418a8cb43c87cdcaa92981948e1b))
* **docker:** admit sends after accepted launch and prioritize stop ([#1668](https://github.com/The-Vibe-Company/armada/issues/1668)) ([27a315e](https://github.com/The-Vibe-Company/armada/commit/27a315e83908163b6260d991b4c8621a74496f81))
* **docker:** distinguish GitHub runtime delivery failures ([#1650](https://github.com/The-Vibe-Company/armada/issues/1650)) ([2ee2056](https://github.com/The-Vibe-Company/armada/commit/2ee20562d96c430ba2e493e243920c31e11a2461))
* **docker:** repair repository snapshot builds and report failures ([#1638](https://github.com/The-Vibe-Company/armada/issues/1638)) ([c6462cb](https://github.com/The-Vibe-Company/armada/commit/c6462cb56831fda3b500859bc678d70d9e0cdb98))
* **docker:** return accepted launches before repository preparation ([#1645](https://github.com/The-Vibe-Company/armada/issues/1645)) ([39e6925](https://github.com/The-Vibe-Company/armada/commit/39e6925bf34b65ff83206926694395fe9b55bd4f))
* **docker:** return launch conversations in queued send receipts ([#1690](https://github.com/The-Vibe-Company/armada/issues/1690)) ([a5da7b4](https://github.com/The-Vibe-Company/armada/commit/a5da7b4535a92ec1242f4e67d42aa1d9d2f1a9b5))
* **docker:** use a buildx-compatible snapshot secret source ([#1651](https://github.com/The-Vibe-Company/armada/issues/1651)) ([ff381ce](https://github.com/The-Vibe-Company/armada/commit/ff381cefee2dfddcd9d6534d19ccae7a75cff1ce))
* **docker:** use a GitHub-capable source deployment image ([#1657](https://github.com/The-Vibe-Company/armada/issues/1657)) ([2dd4f08](https://github.com/The-Vibe-Company/armada/commit/2dd4f0869335bf6522a88d184434588069f3a3d7))
* **docker:** use the owner default model account when omitted ([#1640](https://github.com/The-Vibe-Company/armada/issues/1640)) ([0c625ca](https://github.com/The-Vibe-Company/armada/commit/0c625ca5cda60fea48221233341d57b8bda5fff9))
* **opencode:** publish terminal answer snapshots and verify usage projection ([#1646](https://github.com/The-Vibe-Company/armada/issues/1646)) ([15afda9](https://github.com/The-Vibe-Company/armada/commit/15afda9029c204b72d6b33fa133c0a04d637a13d))
* **release:** check environment configuration before publication ([#1637](https://github.com/The-Vibe-Company/armada/issues/1637)) ([ab17966](https://github.com/The-Vibe-Company/armada/commit/ab17966168b86f98bee4b90ca746960c4d9c25a9))
* **smoke:** explain accounts matrix configuration failures ([#1678](https://github.com/The-Vibe-Company/armada/issues/1678)) ([edbb2d4](https://github.com/The-Vibe-Company/armada/commit/edbb2d4354b92abe154ac60aeca00b27f61af226))
* **smoke:** keep accounts without deployments in the matrix ([#1685](https://github.com/The-Vibe-Company/armada/issues/1685)) ([3a567e6](https://github.com/The-Vibe-Company/armada/commit/3a567e608ce4e38483a57e45b272453fe342ede1))
* **smoke:** measure turn polling and reconcile settled deletion ([#1611](https://github.com/The-Vibe-Company/armada/issues/1611)) ([0197015](https://github.com/The-Vibe-Company/armada/commit/01970155b8a270bfc323d2bb322b09c3cec8c68f))
* **smoke:** reconcile fenced scoped turns and pending cleanup ([#1648](https://github.com/The-Vibe-Company/armada/issues/1648)) ([fee1b4a](https://github.com/The-Vibe-Company/armada/commit/fee1b4a43e403e713d5f39d0532b77113172e2c9))
* **smoke:** report blocked Docker recall and usage probes ([#1689](https://github.com/The-Vibe-Company/armada/issues/1689)) ([5a5e6bf](https://github.com/The-Vibe-Company/armada/commit/5a5e6bf0991532712844e4fb2b829d2e57797a04))

## [2.29.0](https://github.com/The-Vibe-Company/armada/compare/v2.28.0...v2.29.0) (2026-11-13)


### Features

* **devx:** guide first launches and streamline contributor checks ([#1587](https://github.com/The-Vibe-Company/armada/issues/1587)) ([89ee61f](https://github.com/The-Vibe-Company/armada/commit/89ee61ff8cd0f82e64e133812a4f0504702ae7ce))
* **docker:** checkpoint idle workers and wake on send ([#1576](https://github.com/The-Vibe-Company/armada/issues/1576)) ([b9cd97c](https://github.com/The-Vibe-Company/armada/commit/b9cd97c72b3c385d9581e5a84798f625cf34f944))
* **docker:** launch only the release-pinned Armada environment ([#1536](https://github.com/The-Vibe-Company/armada/issues/1536)) ([e528e7f](https://github.com/The-Vibe-Company/armada/commit/e528e7f8728b4cdad3ece55075219d465b365bdb))
* **docker:** launch repository workspaces and authorized host snapshots ([#1497](https://github.com/The-Vibe-Company/armada/issues/1497)) ([41f1d33](https://github.com/The-Vibe-Company/armada/commit/41f1d33204795909b3f9fe1d02b28aa1d9963283))
* **docker:** offer snapshot rebuilds on newer Armada versions ([#1574](https://github.com/The-Vibe-Company/armada/issues/1574)) ([728daa5](https://github.com/The-Vibe-Company/armada/commit/728daa5ffb662b3c72fcd17d8ef4e78d04fe8508))
* **runtime:** checkpoint and pause idle sandboxes ([#1563](https://github.com/The-Vibe-Company/armada/issues/1563)) ([1deada5](https://github.com/The-Vibe-Company/armada/commit/1deada5e873ed8f9dd89ae3fac5f9dcf58d949be))
* **runtime:** wake checkpointed sandboxes on send ([#1564](https://github.com/The-Vibe-Company/armada/issues/1564)) ([dd9d9d8](https://github.com/The-Vibe-Company/armada/commit/dd9d9d87d739535890fb4cf6fde39fdc592a95d7))
* **sandboxes:** show checkpointed idle stops as paused ([#1565](https://github.com/The-Vibe-Company/armada/issues/1565)) ([3909f4c](https://github.com/The-Vibe-Company/armada/commit/3909f4ce4caccd7dee9ea941114619550d5ffa1a))
* **smoke:** add account matrix observations to provider parity ([#1583](https://github.com/The-Vibe-Company/armada/issues/1583)) ([4aad551](https://github.com/The-Vibe-Company/armada/commit/4aad55124af6ef42443de052c6e61cbcf9d1b24d))
* **smoke:** verify usage and exact cost across resume ([#1545](https://github.com/The-Vibe-Company/armada/issues/1545)) ([cda97e0](https://github.com/The-Vibe-Company/armada/commit/cda97e0d3bec4d6432daa49ba8e6ff3fbf1f3d5f))


### Bug Fixes

* **dashboard:** guide model checks with named sandbox choices ([#1602](https://github.com/The-Vibe-Company/armada/issues/1602)) ([3a22273](https://github.com/The-Vibe-Company/armada/commit/3a222730b9c66a0093784bb62658c6afb890844f))
* **dashboard:** put sandbox conversations before machine details ([#1586](https://github.com/The-Vibe-Company/armada/issues/1586)) ([ccf0c6e](https://github.com/The-Vibe-Company/armada/commit/ccf0c6e93485a05d2cf8b01a2b35abb72e0146be))
* **dashboard:** read a Docker sandbox page in plain names ([#1540](https://github.com/The-Vibe-Company/armada/issues/1540)) ([ccf0c21](https://github.com/The-Vibe-Company/armada/commit/ccf0c21b458bce710abde96e16a248587f9a20bc))
* **dashboard:** separate unfinished host setup from machines ([#1589](https://github.com/The-Vibe-Company/armada/issues/1589)) ([8104a56](https://github.com/The-Vibe-Company/armada/commit/8104a566f06824e00b6c2ab8999e1bdac9db316c))
* **dashboard:** show safe readable composer failures ([#1598](https://github.com/The-Vibe-Company/armada/issues/1598)) ([6e83c22](https://github.com/The-Vibe-Company/armada/commit/6e83c225be30036fe743ce1a30965fa3efaf3d60))
* **dashboard:** surface model choices in the launch form ([#1595](https://github.com/The-Vibe-Company/armada/issues/1595)) ([d459af1](https://github.com/The-Vibe-Company/armada/commit/d459af1c2a68668573d3039098723229076b6b16))
* **deploy:** restore staging dashboard without Railway token ([#1567](https://github.com/The-Vibe-Company/armada/issues/1567)) ([0dba08f](https://github.com/The-Vibe-Company/armada/commit/0dba08f3d87116bf709a6843db142afcf53b4632))
* **deploy:** retain previous deployment during promotion overlap ([#1572](https://github.com/The-Vibe-Company/armada/issues/1572)) ([fb74081](https://github.com/The-Vibe-Company/armada/commit/fb74081af820ca11912c688dd2ca1ecb19058f5c))
* **docker:** preserve source-deploy launch and host compatibility ([#1566](https://github.com/The-Vibe-Company/armada/issues/1566)) ([4f62bf7](https://github.com/The-Vibe-Company/armada/commit/4f62bf7a97df4dd72502da51b164e2a68f728559))
* **host:** reconcile reused registrations and upgrade safely ([#1543](https://github.com/The-Vibe-Company/armada/issues/1543)) ([06ee2e3](https://github.com/The-Vibe-Company/armada/commit/06ee2e3ede67ed6663b830e75a07a6f89b3fbdd5))
* **runtime:** prepare Boat GitHub access before resumed inference ([#1590](https://github.com/The-Vibe-Company/armada/issues/1590)) ([1f8b4f8](https://github.com/The-Vibe-Company/armada/commit/1f8b4f8a227b948eb039d03f2fc978f0a9519efd))
* **smoke:** exclude Boat from staging acceptance ([#1601](https://github.com/The-Vibe-Company/armada/issues/1601)) ([571a003](https://github.com/The-Vibe-Company/armada/commit/571a003da868ad46adee79f8b28c992f40b48b19))

## [2.28.0](https://github.com/The-Vibe-Company/armada/compare/v2.27.0...v2.28.0) (2026-11-13)


### Features

* **cli:** complete email login through a bound browser link ([#1514](https://github.com/The-Vibe-Company/armada/issues/1514)) ([0df979d](https://github.com/The-Vibe-Company/armada/commit/0df979d20922271034c3fd7082e662570df0ce9d))
* **cli:** install the local Docker host through Armada ([#1534](https://github.com/The-Vibe-Company/armada/issues/1534)) ([4b93ff1](https://github.com/The-Vibe-Company/armada/commit/4b93ff15eb4bdea74b72d0fcfdc9ab0c94206c51))
* **dashboard:** add a Docker host with one copyable command ([#1481](https://github.com/The-Vibe-Company/armada/issues/1481)) ([6cb556d](https://github.com/The-Vibe-Company/armada/commit/6cb556de772bcf2927472d0381c32b9e5b044557))
* **dashboard:** add a model connection by choosing a provider ([#1493](https://github.com/The-Vibe-Company/armada/issues/1493)) ([ceaa5dd](https://github.com/The-Vibe-Company/armada/commit/ceaa5dd286f35f5167ef47d9e40b369eb9c73ed6))
* **dashboard:** add a Providers section with a Cloud page ([#1484](https://github.com/The-Vibe-Company/armada/issues/1484)) ([c149883](https://github.com/The-Vibe-Company/armada/commit/c1498831fa4f22f5bc451c59d8b700c3516334b2))
* **dashboard:** launch on a Docker host with any agent and no image to choose ([#1520](https://github.com/The-Vibe-Company/armada/issues/1520)) ([8e67f8e](https://github.com/The-Vibe-Company/armada/commit/8e67f8eeaa590a025d9ed80def93141f35b23880))
* **dashboard:** one clear step to paste a subscription ([#1510](https://github.com/The-Vibe-Company/armada/issues/1510)) ([c8348f8](https://github.com/The-Vibe-Company/armada/commit/c8348f8f7682296f19065bf5fcc182cd35002fe6))
* **dashboard:** open a Docker sandbox like any other ([#1431](https://github.com/The-Vibe-Company/armada/issues/1431)) ([a786bec](https://github.com/The-Vibe-Company/armada/commit/a786becaefb01cefe4439dfb821deefc5183ec95))
* **dashboard:** pick a connection's models at launch ([#1499](https://github.com/The-Vibe-Company/armada/issues/1499)) ([a31e028](https://github.com/The-Vibe-Company/armada/commit/a31e0286c446a4175ec1787cb18ce4f252d3c6df))
* **dashboard:** rename Environments to Snapshots and explain the Skills page ([#1488](https://github.com/The-Vibe-Company/armada/issues/1488)) ([e57effc](https://github.com/The-Vibe-Company/armada/commit/e57effc88b547877ea47e1991d970df7fa7ac7c9))
* **dashboard:** reorder the sidebar and drop search and organizations ([#1478](https://github.com/The-Vibe-Company/armada/issues/1478)) ([5da6c89](https://github.com/The-Vibe-Company/armada/commit/5da6c8900c81e4504f96b8c57e7e186545ee00b5))
* **dashboard:** show a connection's models and prefill its check ([#1506](https://github.com/The-Vibe-Company/armada/issues/1506)) ([f446883](https://github.com/The-Vibe-Company/armada/commit/f446883b24331ff41522adc17f309b2c93550eb5))
* **docker-host:** add one-click install contract and host CLI controls ([#1475](https://github.com/The-Vibe-Company/armada/issues/1475)) ([d8c807a](https://github.com/The-Vibe-Company/armada/commit/d8c807a6e738dca3b6199991521cf7e6fc6bf353))
* **docker-host:** add verified user-service install, status and uninstall ([#1461](https://github.com/The-Vibe-Company/armada/issues/1461)) ([32c4b23](https://github.com/The-Vibe-Company/armada/commit/32c4b237532acd4d926461a5f22483b908348a24))
* **docker:** clone authorized repositories before the first prompt ([#1494](https://github.com/The-Vibe-Company/armada/issues/1494)) ([9a88800](https://github.com/The-Vibe-Company/armada/commit/9a888009752d6047abe27453dd0d0edf0b83b024))
* **docker:** deliver MCP connections and verified skills ([#1491](https://github.com/The-Vibe-Company/armada/issues/1491)) ([9040f24](https://github.com/The-Vibe-Company/armada/commit/9040f248a5feb576f5346c53c6da797444e12937))
* **docker:** enable normal plain-image sandbox launch ([#1429](https://github.com/The-Vibe-Company/armada/issues/1429)) ([ec1f36b](https://github.com/The-Vibe-Company/armada/commit/ec1f36b6950c8ebf79f71f561f7b5b8f574b7705))
* **docker:** enable runtime steer interrupt and exec ([#1480](https://github.com/The-Vibe-Company/armada/issues/1480)) ([ba8ab40](https://github.com/The-Vibe-Company/armada/commit/ba8ab409872349b558c2243061156ef8dd57b711))
* **docker:** fetch a missing image on the host and explain a failed fetch ([#1525](https://github.com/The-Vibe-Company/armada/issues/1525)) ([c148e4e](https://github.com/The-Vibe-Company/armada/commit/c148e4e6d1d650e33646032216f05a8705dd087e))
* **docker:** launch host-approved immutable local image IDs ([#1523](https://github.com/The-Vibe-Company/armada/issues/1523)) ([1f0ffe0](https://github.com/The-Vibe-Company/armada/commit/1f0ffe0beec99786a2597bf59a9c08d82135de93))
* **docker:** launch on a host with Armada's default image ([#1511](https://github.com/The-Vibe-Company/armada/issues/1511)) ([482ae3e](https://github.com/The-Vibe-Company/armada/commit/482ae3e36ee08bc56e3f5dc2585536c21b31aa91))
* **docker:** launch templates and routines on owned hosts ([#1509](https://github.com/The-Vibe-Company/armada/issues/1509)) ([e285146](https://github.com/The-Vibe-Company/armada/commit/e285146877e9cb693318a5a76f7423a50f103d4c))
* **docker:** publish the official sandbox image with releases ([#1531](https://github.com/The-Vibe-Company/armada/issues/1531)) ([178685a](https://github.com/The-Vibe-Company/armada/commit/178685a56e66be75576e9a292799925367be08bd))
* **docker:** support harnesses and retained session costs ([#1456](https://github.com/The-Vibe-Company/armada/issues/1456)) ([e12d346](https://github.com/The-Vibe-Company/armada/commit/e12d3466fc21fc637ebadb3e185c688a86c0d80e))
* **docker:** support normal follow-up and same-host resume ([#1442](https://github.com/The-Vibe-Company/armada/issues/1442)) ([4a9d5c7](https://github.com/The-Vibe-Company/armada/commit/4a9d5c7a8fa3eae13394c624b988cd085f99782e))
* **host:** bootstrap the pinned CLI with a standalone fallback ([#1538](https://github.com/The-Vibe-Company/armada/issues/1538)) ([c4f5bee](https://github.com/The-Vibe-Company/armada/commit/c4f5beeed3786a28b5cc22c0f008968ee7ca3fab))
* **hosts:** expose normal Docker sandbox controls ([#1416](https://github.com/The-Vibe-Company/armada/issues/1416)) ([72f2459](https://github.com/The-Vibe-Company/armada/commit/72f2459daac7ee16fed71dda983ef7c52a28f3a4))
* **modal:** continue active Codex runtime conversations ([#1448](https://github.com/The-Vibe-Company/armada/issues/1448)) ([d5091a9](https://github.com/The-Vibe-Company/armada/commit/d5091a9a7ea67d9d54a21e4dd5bf1413b59351b5))
* **modal:** deliver frozen readable variables through enrolment ([#1512](https://github.com/The-Vibe-Company/armada/issues/1512)) ([05f4eee](https://github.com/The-Vibe-Company/armada/commit/05f4eee8ef4645237d8daaf59bdff45709be4906))
* **modal:** deliver GitHub through the shared runtime broker ([#1462](https://github.com/The-Vibe-Company/armada/issues/1462)) ([32c6e46](https://github.com/The-Vibe-Company/armada/commit/32c6e461d6a8c090e48c353c8eb47e79a3614f77))
* **modal:** deliver remote MCP through common runtime epochs ([#1486](https://github.com/The-Vibe-Company/armada/issues/1486)) ([d0d1684](https://github.com/The-Vibe-Company/armada/commit/d0d1684b20752cb197ed2338d1318855521bb52b))
* **modal:** install skill defaults through the shared runtime ([#1490](https://github.com/The-Vibe-Company/armada/issues/1490)) ([9ff76ec](https://github.com/The-Vibe-Company/armada/commit/9ff76ec8887579e166d954aca1c98febeba9408c))
* **modal:** launch Codex through common dial-out transport ([#1438](https://github.com/The-Vibe-Company/armada/issues/1438)) ([3716a59](https://github.com/The-Vibe-Company/armada/commit/3716a59ce7544b3e8472cdc8237da3ef05a2d589))
* **modal:** preserve runtime disk and session across resume ([#1455](https://github.com/The-Vibe-Company/armada/issues/1455)) ([884ad48](https://github.com/The-Vibe-Company/armada/commit/884ad485d25ff354a599635953c4c2633d9fdca9))
* **runtime:** enable Boat interrupt, steer and exec ([#1472](https://github.com/The-Vibe-Company/armada/issues/1472)) ([cb440f8](https://github.com/The-Vibe-Company/armada/commit/cb440f8881f3424eac7658b144bbf795da9c3445))
* **runtime:** install default skills before Boat inference ([#1417](https://github.com/The-Vibe-Company/armada/issues/1417)) ([e283797](https://github.com/The-Vibe-Company/armada/commit/e2837974caf3d3af1b95a042f32efe132876030e))
* **runtime:** prepare MCP through standard launch and turn flows ([#1407](https://github.com/The-Vibe-Company/armada/issues/1407)) ([25ec4d8](https://github.com/The-Vibe-Company/armada/commit/25ec4d8e671035f80566aa18804dc8b801409d2e))
* **runtime:** refresh repositories and run launch init privately ([#1502](https://github.com/The-Vibe-Company/armada/issues/1502)) ([d2e98f6](https://github.com/The-Vibe-Company/armada/commit/d2e98f67e597e950c44232caa011930dcbb6823f))
* **runtime:** run Claude through the Boat runtime lifecycle ([#1428](https://github.com/The-Vibe-Company/armada/issues/1428)) ([8dce072](https://github.com/The-Vibe-Company/armada/commit/8dce07279dfe9898353ec096cf752a72fa695555))
* **smoke:** report lifecycle parity across three providers ([#1476](https://github.com/The-Vibe-Company/armada/issues/1476)) ([d543308](https://github.com/The-Vibe-Company/armada/commit/d543308c5e2c278d9c970b2cb60c16facb299b7e))


### Bug Fixes

* **cli:** guide sign-in and retry unauthenticated commands ([#1505](https://github.com/The-Vibe-Company/armada/issues/1505)) ([fb2fc62](https://github.com/The-Vibe-Company/armada/commit/fb2fc6249303bc30045f4865244988e3cee36f82))
* **cli:** serialize rotating session refresh across processes ([#1516](https://github.com/The-Vibe-Company/armada/issues/1516)) ([f88b6aa](https://github.com/The-Vibe-Company/armada/commit/f88b6aafe669e24183ad79211f9cdb6ced28b1ad))
* **dashboard:** send follow-up messages to a Docker sandbox ([#1529](https://github.com/The-Vibe-Company/armada/issues/1529)) ([a2542ad](https://github.com/The-Vibe-Company/armada/commit/a2542adb17799be195e62dc6738719a67bd89e3b))
* **host:** recover installer reruns and explain connection waiting ([#1521](https://github.com/The-Vibe-Company/armada/issues/1521)) ([b1f9a56](https://github.com/The-Vibe-Company/armada/commit/b1f9a56121c36c6fcace26f9ea95779dd78a390e))
* **runtime:** keep subscription migration out of enrolled Boat guests ([#1426](https://github.com/The-Vibe-Company/armada/issues/1426)) ([91f43f8](https://github.com/The-Vibe-Company/armada/commit/91f43f8b43c4bd6f29e3e9c8056ea3d675f20585))
* **runtime:** keep the native SSH GitHub broker within its bundle budget ([#1412](https://github.com/The-Vibe-Company/armada/issues/1412)) ([e7356c0](https://github.com/The-Vibe-Company/armada/commit/e7356c000f024407d0623896e6a0e63216cae36f))
* **runtime:** preserve admitted costs in usage uploads ([#1418](https://github.com/The-Vibe-Company/armada/issues/1418)) ([254bd61](https://github.com/The-Vibe-Company/armada/commit/254bd611ee5b6abc0ebfca555bf22c5d4250c806))
* **runtime:** publish only requestable server image artifacts ([#1469](https://github.com/The-Vibe-Company/armada/issues/1469)) ([167e1b7](https://github.com/The-Vibe-Company/armada/commit/167e1b751782911a002d8cf746118491b2bcc2fe))
* **server:** fence steer admission against background observations ([#1451](https://github.com/The-Vibe-Company/armada/issues/1451)) ([197a758](https://github.com/The-Vibe-Company/armada/commit/197a758d628a89a3e3d94e167787cc1403421c51))
* **smoke:** batch runtime MCP and skills in three prompts ([#1433](https://github.com/The-Vibe-Company/armada/issues/1433)) ([1709cb1](https://github.com/The-Vibe-Company/armada/commit/1709cb1771ab67e6ceab6408ca87eaf97229d0b6))
* **smoke:** expose parity failures and reconcile provider lifecycle ([#1535](https://github.com/The-Vibe-Company/armada/issues/1535)) ([ab6583a](https://github.com/The-Vibe-Company/armada/commit/ab6583a411ff77ce5e457bc4d4fe8b42ba74592e))
* **smoke:** read dashboard data without a password account ([#1468](https://github.com/The-Vibe-Company/armada/issues/1468)) ([e6c4e41](https://github.com/The-Vibe-Company/armada/commit/e6c4e41733c2227ea658904f4efd2eb6362294fb))
* **smoke:** reconcile asynchronous deletes and report safe failures ([#1413](https://github.com/The-Vibe-Company/armada/issues/1413)) ([0ac1373](https://github.com/The-Vibe-Company/armada/commit/0ac1373780e7f2767234012a46d19c723954d0c7))
* **smoke:** reconcile parity cleanup after failed probes ([#1542](https://github.com/The-Vibe-Company/armada/issues/1542)) ([1f36788](https://github.com/The-Vibe-Company/armada/commit/1f36788492d67c3a57565038d5115689a41fcf97))
* **smoke:** settle parent cleanup before delegated child deletion ([#1415](https://github.com/The-Vibe-Company/armada/issues/1415)) ([044e857](https://github.com/The-Vibe-Company/armada/commit/044e857d29664f101506b7471c29656dcd0adad8))


### Performance Improvements

* **ci:** consolidate PostgreSQL setup outside unit shards ([#1427](https://github.com/The-Vibe-Company/armada/issues/1427)) ([9e32896](https://github.com/The-Vibe-Company/armada/commit/9e32896b89cf589ab4b089457307c6ea458c9d14))
* **ci:** rebalance unit shards from measured file wall times ([#1434](https://github.com/The-Vibe-Company/armada/issues/1434)) ([5b271b6](https://github.com/The-Vibe-Company/armada/commit/5b271b673aaa5f8712a992dc42d29cb1c47a7ddb))
* **ci:** run native contracts alongside typechecking ([#1432](https://github.com/The-Vibe-Company/armada/issues/1432)) ([31af1bb](https://github.com/The-Vibe-Company/armada/commit/31af1bb8b5bee8b0581006ad78ebf6ab94e84528))
* **test:** delete duplicate MCP fixture isolation assertions ([#1435](https://github.com/The-Vibe-Company/armada/issues/1435)) ([a515d51](https://github.com/The-Vibe-Company/armada/commit/a515d51945e223b7848163d25e0fc9039617477a))
* **test:** delete duplicate migration history replay ([#1437](https://github.com/The-Vibe-Company/armada/issues/1437)) ([c2071d7](https://github.com/The-Vibe-Company/armada/commit/c2071d729244409e0aeec76eb0b4f7500eebac0d))
* **test:** prune repeated native credential consumers ([#1447](https://github.com/The-Vibe-Company/armada/issues/1447)) ([b5c4914](https://github.com/The-Vibe-Company/armada/commit/b5c4914292c696db0ee816713016af9513511a11))
* **test:** remove disk syncs from epoch admission coverage ([#1444](https://github.com/The-Vibe-Company/armada/issues/1444)) ([f652da7](https://github.com/The-Vibe-Company/armada/commit/f652da742452e2c3fcb7f0ad486a666ba03a0d13))
* **test:** remove disk syncs from GitHub control coverage ([#1445](https://github.com/The-Vibe-Company/armada/issues/1445)) ([b85c9b6](https://github.com/The-Vibe-Company/armada/commit/b85c9b6a1c614c47cc6ff0dbd7253594d445bddd))
* **test:** replace database schema fixture with cheaper guard proof ([#1439](https://github.com/The-Vibe-Company/armada/issues/1439)) ([e1628c0](https://github.com/The-Vibe-Company/armada/commit/e1628c0e10ff171bfdd8d7fb1bb86e78710ba4ed))

## [2.27.0](https://github.com/The-Vibe-Company/armada/compare/v2.26.0...v2.27.0) (2026-11-13)


### Features

* **dashboard:** Docker hosts page with add and revoke ([#1384](https://github.com/The-Vibe-Company/armada/issues/1384)) ([b6d8839](https://github.com/The-Vibe-Company/armada/commit/b6d88397e2e30bae9ba5d9db2ed2af5e18b0ce78))
* **dashboard:** launch Codex on a Docker host ([#1392](https://github.com/The-Vibe-Company/armada/issues/1392)) ([b3cd2e3](https://github.com/The-Vibe-Company/armada/commit/b3cd2e35b4435ecb7cf08ca4d027a858aef4091a))
* **dashboard:** sort sandboxes newest first by default ([#1375](https://github.com/The-Vibe-Company/armada/issues/1375)) ([c528a47](https://github.com/The-Vibe-Company/armada/commit/c528a474bd08cf106f5f7d034782ad1bf871d0ad))
* **hosts:** continue Docker Codex conversations ([#1386](https://github.com/The-Vibe-Company/armada/issues/1386)) ([9d23df8](https://github.com/The-Vibe-Company/armada/commit/9d23df8b96a4c65f74ae9b8a195b224bbcb0a48f))
* **hosts:** expose opt-in Docker one-prompt lifecycle ([#1376](https://github.com/The-Vibe-Company/armada/issues/1376)) ([70a3ccd](https://github.com/The-Vibe-Company/armada/commit/70a3ccdb1089fb6b140c2cdc95fa9c9b971c87cb))
* **runtime:** configure remote MCP through enrolled Boat runtimes ([#1377](https://github.com/The-Vibe-Company/armada/issues/1377)) ([33a0e22](https://github.com/The-Vibe-Company/armada/commit/33a0e22e36e698272a672e3a9838f6c9e2e45b20))


### Bug Fixes

* **dashboard:** leave out a sandbox list row that does not match its contract ([#1401](https://github.com/The-Vibe-Company/armada/issues/1401)) ([8bfba25](https://github.com/The-Vibe-Company/armada/commit/8bfba2522f9580883b2f6f797615155f1d668c4e))
* **dashboard:** list sandboxes on Docker hosts ([#1397](https://github.com/The-Vibe-Company/armada/issues/1397)) ([f4aeb22](https://github.com/The-Vibe-Company/armada/commit/f4aeb22553793da96695b4ff887ec7cf896e6acf))
* **dashboard:** wait for a launch and follow an unanswered one ([#1370](https://github.com/The-Vibe-Company/armada/issues/1370)) ([6a8801d](https://github.com/The-Vibe-Company/armada/commit/6a8801dd088afb7630962cc6ea6be092f59eadd7))
* **otto:** bound snapshots to the live fleet ([#1373](https://github.com/The-Vibe-Company/armada/issues/1373)) ([2165789](https://github.com/The-Vibe-Company/armada/commit/216578955a009a0674f986ba348ea0538f8e5fb1))
* **otto:** prevent read views from hanging on projection writes ([#1368](https://github.com/The-Vibe-Company/armada/issues/1368)) ([4b678de](https://github.com/The-Vibe-Company/armada/commit/4b678de81335282d9f5ef05c15e704c762fa917a))
* **pricing:** admit custom connection model prices ([#1395](https://github.com/The-Vibe-Company/armada/issues/1395)) ([17efd40](https://github.com/The-Vibe-Company/armada/commit/17efd40d9b761c8f40d892e01a6876afe244518a))
* **smoke:** delete receipted sandboxes and sweep known leftovers ([#1403](https://github.com/The-Vibe-Company/armada/issues/1403)) ([941c98b](https://github.com/The-Vibe-Company/armada/commit/941c98bede6ed7c269569cd61bfcc6f53eaeeac2))


### Performance Improvements

* **test:** reuse connection pricing and model state fixtures ([#1389](https://github.com/The-Vibe-Company/armada/issues/1389)) ([8597b46](https://github.com/The-Vibe-Company/armada/commit/8597b46c1948683ec91238c8a6e303678ea7ac1b))
* **test:** reuse Modal and golden restore SQL fixtures ([#1379](https://github.com/The-Vibe-Company/armada/issues/1379)) ([f0b15c8](https://github.com/The-Vibe-Company/armada/commit/f0b15c84614a54efbf84c919e0950c13bdc8021e))
* **test:** reuse retained runtime and preservation fixtures ([#1399](https://github.com/The-Vibe-Company/armada/issues/1399)) ([53ba87d](https://github.com/The-Vibe-Company/armada/commit/53ba87d7fbd53c7224c674632d1de3a23ad54ea7))
* **test:** reuse row-only application vault fixtures ([#1371](https://github.com/The-Vibe-Company/armada/issues/1371)) ([bb53067](https://github.com/The-Vibe-Company/armada/commit/bb53067a74c95a0ea307d489d758d13ba52801d5))
* **test:** reuse scheduler and runtime event fixtures ([#1378](https://github.com/The-Vibe-Company/armada/issues/1378)) ([24666ed](https://github.com/The-Vibe-Company/armada/commit/24666ed8d0363ee5e819af2567754a4d286428c8))

## [2.26.0](https://github.com/The-Vibe-Company/armada/compare/v2.25.0...v2.26.0) (2026-11-13)


### Features

* **boat:** bootstrap verified enrolled runtime executable ([#1292](https://github.com/The-Vibe-Company/armada/issues/1292)) ([eb3e1ae](https://github.com/The-Vibe-Company/armada/commit/eb3e1ae6a84d11e8cebd70181ec6c3321668c43d))
* **cli:** set prices on custom model connections ([#1281](https://github.com/The-Vibe-Company/armada/issues/1281)) ([5fd686b](https://github.com/The-Vibe-Company/armada/commit/5fd686bd6a046762217ed80bd852fcefbbc835d9))
* **dashboard:** add runtime-backed connection checks ([#1244](https://github.com/The-Vibe-Company/armada/issues/1244)) ([3808da8](https://github.com/The-Vibe-Company/armada/commit/3808da8aff4eeb9b95ea21b6d6843caa008404fa))
* **dashboard:** pick model connections in templates ([#1276](https://github.com/The-Vibe-Company/armada/issues/1276)) ([f0e3065](https://github.com/The-Vibe-Company/armada/commit/f0e3065f141d902f72163b78055b110b592d05c0))
* **dashboard:** set prices on custom model connections ([#1285](https://github.com/The-Vibe-Company/armada/issues/1285)) ([cdf6915](https://github.com/The-Vibe-Company/armada/commit/cdf6915a3cb7b80c9d8d538991e44a4e9e50f4cf))
* **dashboard:** the read-only Otto page (tasks, who owns what, orphans of the day) ([#1306](https://github.com/The-Vibe-Company/armada/issues/1306)) ([32f90fc](https://github.com/The-Vibe-Company/armada/commit/32f90fc619577b7f3b3775941033aad31dd4994e))
* **db:** bind plain-image Docker sandboxes to registered hosts ([#1345](https://github.com/The-Vibe-Company/armada/issues/1345)) ([5840a3c](https://github.com/The-Vibe-Company/armada/commit/5840a3ca9f50786e8451bf0a7f756451226caf15))
* **harness:** launch OpenCode on Modal through ACP v1 ([#1311](https://github.com/The-Vibe-Company/armada/issues/1311)) ([a73b192](https://github.com/The-Vibe-Company/armada/commit/a73b192023e213f03f197331c9ad3c674babc1d5))
* **hosts:** add opt-in Docker host registration daemon ([#1335](https://github.com/The-Vibe-Company/armada/issues/1335)) ([ad77191](https://github.com/The-Vibe-Company/armada/commit/ad77191876a549af3049faac843a76ac17eb8ce5))
* **hosts:** add owned Docker machine executor ([#1332](https://github.com/The-Vibe-Company/armada/issues/1332)) ([ab3a2a7](https://github.com/The-Vibe-Company/armada/commit/ab3a2a7a0dce0b10df7638aad70a44e15b972b82))
* **hosts:** bind machine jobs to persisted Docker sandboxes ([#1357](https://github.com/The-Vibe-Company/armada/issues/1357)) ([bf128b2](https://github.com/The-Vibe-Company/armada/commit/bf128b274b6d59e81c0a4bc4215b14673d274782))
* **hosts:** bootstrap Docker runtimes through bound enrolment ([#1363](https://github.com/The-Vibe-Company/armada/issues/1363)) ([00d469b](https://github.com/The-Vibe-Company/armada/commit/00d469be7ef69a8e4527aa11f126c8e7165c03e9))
* **hosts:** fence single-use runtime bootstrap delivery ([#1341](https://github.com/The-Vibe-Company/armada/issues/1341)) ([3dabf35](https://github.com/The-Vibe-Company/armada/commit/3dabf3591bc706d6f104ed379e70fedd9d12d3fa))
* **hosts:** install verified runtime into owned Docker workspace ([#1338](https://github.com/The-Vibe-Company/armada/issues/1338)) ([dad9291](https://github.com/The-Vibe-Company/armada/commit/dad9291a39dc0c87515511d4487e9aa6fb9610cc))
* **hosts:** persist scoped Docker registration and machine jobs ([#1333](https://github.com/The-Vibe-Company/armada/issues/1333)) ([7324269](https://github.com/The-Vibe-Company/armada/commit/7324269b1e1c44683b085144549ca3789a005f54))
* **hosts:** reserve Docker sandbox and create job atomically ([#1359](https://github.com/The-Vibe-Company/armada/issues/1359)) ([a1a485c](https://github.com/The-Vibe-Company/armada/commit/a1a485ca3d3c06161384eb5d6c474e12f1c99f19))
* **otto:** derive owners and retain daily orphan detections ([#1313](https://github.com/The-Vibe-Company/armada/issues/1313)) ([bff7259](https://github.com/The-Vibe-Company/armada/commit/bff7259b39a7fe3e5ac82a129d7cd146a977231f))
* **otto:** expose conservative read models with explicit ownership gaps ([#1283](https://github.com/The-Vibe-Company/armada/issues/1283)) ([48afd29](https://github.com/The-Vibe-Company/armada/commit/48afd2987f62dc8b22e0e2fb3f9827029f4a8eb5))
* **otto:** journal GitHub observations without controlling workers ([#1280](https://github.com/The-Vibe-Company/armada/issues/1280)) ([10b7c92](https://github.com/The-Vibe-Company/armada/commit/10b7c92aba1c54c2b06506ceae0d247e2968b862))
* **otto:** observe exact-head GitHub work evidence ([#1315](https://github.com/The-Vibe-Company/armada/issues/1315)) ([dbc94d9](https://github.com/The-Vibe-Company/armada/commit/dbc94d98fdc9343e9d0e98984f773413cb1fc8c5))
* **otto:** read required checks from active branch rules ([#1320](https://github.com/The-Vibe-Company/armada/issues/1320)) ([0aaa7a7](https://github.com/The-Vibe-Company/armada/commit/0aaa7a78a420f304324b52b8f8b95de6f2e651cb))
* **otto:** recognize existing worker ownership reports ([#1317](https://github.com/The-Vibe-Company/armada/issues/1317)) ([c8659f4](https://github.com/The-Vibe-Company/armada/commit/c8659f4b8e39953b203f9b416576f8d076b4e157))
* **runtime:** add ACP v1 driver and pinned OpenCode artifact ([#1297](https://github.com/The-Vibe-Company/armada/issues/1297)) ([f9a51a2](https://github.com/The-Vibe-Company/armada/commit/f9a51a20315a82f6065c8444eb689eaa571096c8))
* **runtime:** add epoch-fenced GitHub access on Boat ([#1360](https://github.com/The-Vibe-Company/armada/issues/1360)) ([15f81db](https://github.com/The-Vibe-Company/armada/commit/15f81dbaecd5da5a391d4c498b342845b6a299ae))
* **runtime:** admit explicitly opted-in Docker runtime grants ([#1351](https://github.com/The-Vibe-Company/armada/issues/1351)) ([a9e6e0e](https://github.com/The-Vibe-Company/armada/commit/a9e6e0e8727b6147faf43ab877c540c8d959e5a1))
* **runtime:** await epoch-pinned durable command replies ([#1294](https://github.com/The-Vibe-Company/armada/issues/1294)) ([255f22f](https://github.com/The-Vibe-Company/armada/commit/255f22fba57b75731c24ff32490d7b91278aa9b7))
* **runtime:** bootstrap enrolled Codex from pinned artifacts ([#1287](https://github.com/The-Vibe-Company/armada/issues/1287)) ([9a2fdf5](https://github.com/The-Vibe-Company/armada/commit/9a2fdf56cf02f116efd648dc918768c498145617))
* **runtime:** bridge Codex agent operations over dial-out ([#1300](https://github.com/The-Vibe-Company/armada/issues/1300)) ([ffb02e8](https://github.com/The-Vibe-Company/armada/commit/ffb02e8557d1dd9c7a53cdb5e3de115f9a812683))
* **runtime:** checkpoint Boat state before compute stop ([#1348](https://github.com/The-Vibe-Company/armada/issues/1348)) ([a4c5373](https://github.com/The-Vibe-Company/armada/commit/a4c53736099065436922e2e83a8570ba48ba4945))
* **runtime:** continue live Boat Codex conversations ([#1343](https://github.com/The-Vibe-Company/armada/issues/1343)) ([2823282](https://github.com/The-Vibe-Company/armada/commit/2823282d266ba05febaf10ad9b64eb89d24f6e12))
* **runtime:** coordinate enrolled Codex startup readiness ([#1302](https://github.com/The-Vibe-Company/armada/issues/1302)) ([91b9acd](https://github.com/The-Vibe-Company/armada/commit/91b9acd653937ac05220161731e1086017743d0d))
* **runtime:** expose fenced Boat bootstrap diagnostics ([#1337](https://github.com/The-Vibe-Company/armada/issues/1337)) ([553bca1](https://github.com/The-Vibe-Company/armada/commit/553bca131d8a10cae7e4d7377a6c666396f26a57))
* **runtime:** fence subscription access by the current epoch ([#1310](https://github.com/The-Vibe-Company/armada/issues/1310)) ([fc64629](https://github.com/The-Vibe-Company/armada/commit/fc6462914f781e271fe6f45eee74d8a230527966))
* **runtime:** hand Boat launches to the enrolled Codex runtime ([#1318](https://github.com/The-Vibe-Company/armada/issues/1318)) ([2f187ba](https://github.com/The-Vibe-Company/armada/commit/2f187ba9d828700d760f46fe741ed77dec26a086))
* **runtime:** install selected pinned harness artifacts ([#1268](https://github.com/The-Vibe-Company/armada/issues/1268)) ([644dbdc](https://github.com/The-Vibe-Company/armada/commit/644dbdcfcbccaf8cbfd7b4aadae5bbd8acc0ff55))
* **runtime:** launch one Boat Codex prompt through the Armada runtime ([#1326](https://github.com/The-Vibe-Company/armada/issues/1326)) ([4fd8329](https://github.com/The-Vibe-Company/armada/commit/4fd8329916b42e48326269713b2638f8594b7026))
* **runtime:** persist fenced journal events and usage ([#1232](https://github.com/The-Vibe-Company/armada/issues/1232)) ([778d70e](https://github.com/The-Vibe-Company/armada/commit/778d70e5ef39ca89930074f761b62c980226031a))
* **runtime:** persist immutable Boat runtime selection ([#1314](https://github.com/The-Vibe-Company/armada/issues/1314)) ([1f36ce3](https://github.com/The-Vibe-Company/armada/commit/1f36ce33808823d82d304321e4c0be15596b91e8))
* **runtime:** preserve OpenCode sessions with sanitized exports ([#1298](https://github.com/The-Vibe-Company/armada/issues/1298)) ([649678d](https://github.com/The-Vibe-Company/armada/commit/649678d44b93e800227c096708469e1d14b55cb4))
* **runtime:** project private Boat Codex launch configuration ([#1305](https://github.com/The-Vibe-Company/armada/issues/1305)) ([4610ba4](https://github.com/The-Vibe-Company/armada/commit/4610ba487f27e2b9387fda6b2bcc60010c1c9606))
* **runtime:** project private Docker Codex configuration ([#1352](https://github.com/The-Vibe-Company/armada/issues/1352)) ([23f2a34](https://github.com/The-Vibe-Company/armada/commit/23f2a344d3ca18906fb3ab9cc7c4da277eec2b4b))
* **runtime:** publish native auth through the current epoch ([#1242](https://github.com/The-Vibe-Company/armada/issues/1242)) ([e9c5361](https://github.com/The-Vibe-Company/armada/commit/e9c5361dd127c5bc0f589e1cdb32152b5be081dd))
* **runtime:** read durable journal history with source provenance ([#1321](https://github.com/The-Vibe-Company/armada/issues/1321)) ([46941c6](https://github.com/The-Vibe-Company/armada/commit/46941c65634be8b9386b3153b9ec9d485c2d7afa))
* **runtime:** resume checkpointed Boat conversations ([#1356](https://github.com/The-Vibe-Company/armada/issues/1356)) ([a912c40](https://github.com/The-Vibe-Company/armada/commit/a912c4005aad50ca710f81bb1825045417308845))
* **runtime:** route persisted Boat runtime targets without native fallback ([#1322](https://github.com/The-Vibe-Company/armada/issues/1322)) ([f14271e](https://github.com/The-Vibe-Company/armada/commit/f14271e3ca875ce94c63d5242fd7e36bb251e07f))


### Bug Fixes

* **access:** fence child initialization from lifecycle cleanup ([#1358](https://github.com/The-Vibe-Company/armada/issues/1358)) ([bbe8460](https://github.com/The-Vibe-Company/armada/commit/bbe8460feeee9d8d6878d6409480cd3fdf187191))
* **accounts:** remove subscription exclusivity ([#1249](https://github.com/The-Vibe-Company/armada/issues/1249)) ([efe0525](https://github.com/The-Vibe-Company/armada/commit/efe0525d18d1185d4b5fb1ffe529dc9e5bc17239))
* **ci:** reduce informational runner contention on pull requests ([#1334](https://github.com/The-Vibe-Company/armada/issues/1334)) ([d434f89](https://github.com/The-Vibe-Company/armada/commit/d434f891213324b769278f047ba12fddd30534bb))
* **ci:** separate timing diagnostics from required verification ([#1316](https://github.com/The-Vibe-Company/armada/issues/1316)) ([fb7c45c](https://github.com/The-Vibe-Company/armada/commit/fb7c45ca9b678f1e19d1c9fdd2403914f5881fda))
* **dashboard:** drop the one-option Kind select from personal provider keys ([#1296](https://github.com/The-Vibe-Company/armada/issues/1296)) ([4d4d40b](https://github.com/The-Vibe-Company/armada/commit/4d4d40b968137565a52880d80e50591345cb935c))
* **hosts:** fence Docker jobs to frozen absolute expiry ([#1346](https://github.com/The-Vibe-Company/armada/issues/1346)) ([fb5ef79](https://github.com/The-Vibe-Company/armada/commit/fb5ef79240b0d53176ed65bfba3a0e9053e11e23))
* **release:** bump the docker-host package with every release ([#1367](https://github.com/The-Vibe-Company/armada/issues/1367)) ([ee862d3](https://github.com/The-Vibe-Company/armada/commit/ee862d398e1893a2ebbbf05a5345f8a17e27535e))
* **runtime:** preserve Boat epoch across launch completion ([#1331](https://github.com/The-Vibe-Company/armada/issues/1331)) ([5b6d798](https://github.com/The-Vibe-Company/armada/commit/5b6d7988a3c82b5e4e1a237704ea80b2738da70b))
* **runtime:** prevent Codex process-loss test from hanging ([#1342](https://github.com/The-Vibe-Company/armada/issues/1342)) ([d8cedd1](https://github.com/The-Vibe-Company/armada/commit/d8cedd15ecf26ec3b4527287d1a5b4e09de10e22))
* **runtime:** publish pinned artifacts in the server image ([#1325](https://github.com/The-Vibe-Company/armada/issues/1325)) ([5756d72](https://github.com/The-Vibe-Company/armada/commit/5756d723a859cc3cb256c53364aeb5da5d531ba5))
* **runtime:** recover Claude usage after stop and resume ([#1336](https://github.com/The-Vibe-Company/armada/issues/1336)) ([a3f3305](https://github.com/The-Vibe-Company/armada/commit/a3f33054df0c5273e4901897ca8b3f765e9d8c4e))
* **runtime:** recover usage after Codex stop and resume ([#1330](https://github.com/The-Vibe-Company/armada/issues/1330)) ([468b48f](https://github.com/The-Vibe-Company/armada/commit/468b48f8e0c31af926bfbd9db282f1ab09601dd0))
* **smoke:** diagnose unproven scoped child messages ([#1355](https://github.com/The-Vibe-Company/armada/issues/1355)) ([1619b29](https://github.com/The-Vibe-Company/armada/commit/1619b294a66c7232826c0a8f03d4f40e6cba9efb))
* **smoke:** target scoped child messages explicitly ([#1264](https://github.com/The-Vibe-Company/armada/issues/1264)) ([e6e3fb3](https://github.com/The-Vibe-Company/armada/commit/e6e3fb35d30121b4e2a42bb51cc1fb76f1d8f4bd))
* **test:** make native GitHub broker phases event-driven ([#1361](https://github.com/The-Vibe-Company/armada/issues/1361)) ([60ac604](https://github.com/The-Vibe-Company/armada/commit/60ac60407d50dd93d2708ec41bc778409638322a))
* **test:** stabilize native GitHub broker fixture phases ([#1304](https://github.com/The-Vibe-Company/armada/issues/1304)) ([c9d0d56](https://github.com/The-Vibe-Company/armada/commit/c9d0d569aa50604ee5d769af6ed5eaa86106a40c))
* **usage:** apply default token rates to ordinary sessions ([#1259](https://github.com/The-Vibe-Company/armada/issues/1259)) ([be4346f](https://github.com/The-Vibe-Company/armada/commit/be4346f0ae438e1b8ce216269fef64b3e2719308))
* **usage:** price Claude cache writes by native TTL ([#1340](https://github.com/The-Vibe-Company/armada/issues/1340)) ([3cb5110](https://github.com/The-Vibe-Company/armada/commit/3cb51100c4c232e217c037466b2db2062c3f1a58))


### Performance Improvements

* **auth:** reuse migrated fixture for row-only SQL tests ([#1288](https://github.com/The-Vibe-Company/armada/issues/1288)) ([2bf9c6c](https://github.com/The-Vibe-Company/armada/commit/2bf9c6ca7922afb3fcdeb891981f87cb912906eb))
* **ci:** accelerate migrated fixtures and shard unit verification ([#1254](https://github.com/The-Vibe-Company/armada/issues/1254)) ([6dc4573](https://github.com/The-Vibe-Company/armada/commit/6dc4573ef92024f8cfa6ddae372af6e0843faffd))
* **cli:** clone migrated fixtures for API integration tests ([#1271](https://github.com/The-Vibe-Company/armada/issues/1271)) ([2266e59](https://github.com/The-Vibe-Company/armada/commit/2266e5970e5adda062c997972f941259b4bae6e7))
* **core:** batch installer and bootstrap policy fixtures ([#1309](https://github.com/The-Vibe-Company/armada/issues/1309)) ([11e6937](https://github.com/The-Vibe-Company/armada/commit/11e693724ec511c8fb1964ccf68a1df6fc6fdc2f))
* **core:** batch isolated legacy client policy fixtures ([#1295](https://github.com/The-Vibe-Company/armada/issues/1295)) ([9f7864b](https://github.com/The-Vibe-Company/armada/commit/9f7864bf892d8371d966967b0220f37abb9508a5))
* **core:** clone migrated fixtures for authorization tests ([#1267](https://github.com/The-Vibe-Company/armada/issues/1267)) ([deeac18](https://github.com/The-Vibe-Company/armada/commit/deeac180ee13ec2147a8ca4f77e021f9b9503ede))
* **core:** clone migrated fixtures for golden database suites ([#1265](https://github.com/The-Vibe-Company/armada/issues/1265)) ([16bf0b5](https://github.com/The-Vibe-Company/armada/commit/16bf0b5143ade71eb65b3231fcf51737dcab07fa))
* **core:** copy pristine Git fixtures for recovery tests ([#1290](https://github.com/The-Vibe-Company/armada/issues/1290)) ([a98b0e3](https://github.com/The-Vibe-Company/armada/commit/a98b0e3bed472fe407045d3eae9c94a74a79eaf4))
* **core:** isolate scan fixtures and prune duplicate regressions ([#1282](https://github.com/The-Vibe-Company/armada/issues/1282)) ([ff62e7d](https://github.com/The-Vibe-Company/armada/commit/ff62e7d14e800ba34bedce8b71d4f3706224a456))
* **core:** reuse migrated database in retirement tests ([#1258](https://github.com/The-Vibe-Company/armada/issues/1258)) ([d6cbec9](https://github.com/The-Vibe-Company/armada/commit/d6cbec90bc16f1076b4164514fca965ceb678ccf))
* **core:** reuse migrated images for provider admission tests ([#1289](https://github.com/The-Vibe-Company/armada/issues/1289)) ([7a7fc33](https://github.com/The-Vibe-Company/armada/commit/7a7fc33586ff00e0b03db3842f2c118399390be9))
* **core:** share migrated database across row-only vault tests ([#1262](https://github.com/The-Vibe-Company/armada/issues/1262)) ([e6117be](https://github.com/The-Vibe-Company/armada/commit/e6117be511732ec7f96afe4d4c4df8e1d03ec4b1))
* **core:** share migrated image bootstrap across row fixtures ([#1293](https://github.com/The-Vibe-Company/armada/issues/1293)) ([dd8ea3d](https://github.com/The-Vibe-Company/armada/commit/dd8ea3d53a276a2c211fc6c657e5d444caa95ef8))
* **test:** restore MCP fixtures from a pristine migrated image ([#1260](https://github.com/The-Vibe-Company/armada/issues/1260)) ([f8b83b4](https://github.com/The-Vibe-Company/armada/commit/f8b83b400be33d30ce4f10e5f13c5a2f4004e8f0))
* **test:** reuse migrated images in remaining MCP SQL fixtures ([#1266](https://github.com/The-Vibe-Company/armada/issues/1266)) ([6943965](https://github.com/The-Vibe-Company/armada/commit/6943965a7cadcc698ad5604fee9103829a7b9d4d))
* **test:** reuse migrated images in vault and authorization fixtures ([#1261](https://github.com/The-Vibe-Company/armada/issues/1261)) ([9175338](https://github.com/The-Vibe-Company/armada/commit/9175338c28353494138545cee403c3f8a734e76b))
* **test:** reuse raw row-only control API fixtures ([#1312](https://github.com/The-Vibe-Company/armada/issues/1312)) ([e1474a2](https://github.com/The-Vibe-Company/armada/commit/e1474a2b110f8a0a2d9317b3494ace812af5e03b))
* **test:** reuse row-only fixtures in MCP server tests ([#1299](https://github.com/The-Vibe-Company/armada/issues/1299)) ([19447a0](https://github.com/The-Vibe-Company/armada/commit/19447a00c0ebb8180fbbed0bb9171d289fd96a2a))
* **test:** reuse row-only golden build job fixtures ([#1365](https://github.com/The-Vibe-Company/armada/issues/1365)) ([0b43fb7](https://github.com/The-Vibe-Company/armada/commit/0b43fb75f12540b1f5931a4622932512b491c2fb))
* **test:** reuse row-only orchestrator child fixtures ([#1350](https://github.com/The-Vibe-Company/armada/issues/1350)) ([631c44f](https://github.com/The-Vibe-Company/armada/commit/631c44fed2f0e028a0ae121c229d8bfe2ff19290))
* **test:** reuse row-only orchestrator lifecycle fixtures ([#1275](https://github.com/The-Vibe-Company/armada/issues/1275)) ([c5df4af](https://github.com/The-Vibe-Company/armada/commit/c5df4af4ddfddac2af691ac1ecd6e853c6e8b06b))
* **test:** reuse row-only orchestrator recovery fixtures ([#1291](https://github.com/The-Vibe-Company/armada/issues/1291)) ([1bcf32f](https://github.com/The-Vibe-Company/armada/commit/1bcf32fc4caa228519cb52879fe4aa8f2f750bbc))
* **test:** reuse row-only runtime command fixtures ([#1353](https://github.com/The-Vibe-Company/armada/issues/1353)) ([95eb8ea](https://github.com/The-Vibe-Company/armada/commit/95eb8ea49e9c999b4b535c7233371da78d3c62e2))
* **test:** reuse row-only sandbox lifecycle fixtures ([#1349](https://github.com/The-Vibe-Company/armada/issues/1349)) ([3e4959a](https://github.com/The-Vibe-Company/armada/commit/3e4959a32fe94e2cfe8fdce5a3735214bd07ab07))
* **test:** reuse row-only template fixtures ([#1347](https://github.com/The-Vibe-Company/armada/issues/1347)) ([98be44c](https://github.com/The-Vibe-Company/armada/commit/98be44caa0f6a2ed7ee85a321141744a90b5c92b))
* **test:** share row-only database fixtures with create jobs ([#1286](https://github.com/The-Vibe-Company/armada/issues/1286)) ([2fd0767](https://github.com/The-Vibe-Company/armada/commit/2fd07679adbdf4606521c545ec17fc5bfc222707))

## [2.25.0](https://github.com/The-Vibe-Company/armada/compare/v2.24.0...v2.25.0) (2026-11-12)


### Features

* **accounts:** share server-owned Codex subscriptions across sandboxes ([#1186](https://github.com/The-Vibe-Company/armada/issues/1186)) ([8d78ebd](https://github.com/The-Vibe-Company/armada/commit/8d78ebde1752ecb101fe886d92f7746e19693093))
* **cli:** add Claude gateway connection fields ([#1216](https://github.com/The-Vibe-Company/armada/issues/1216)) ([63e475c](https://github.com/The-Vibe-Company/armada/commit/63e475c7cd037746b326ee5473d9fa1707ce2da7))
* **cli:** add Codex custom endpoint fields ([#1199](https://github.com/The-Vibe-Company/armada/issues/1199)) ([fbb61c7](https://github.com/The-Vibe-Company/armada/commit/fbb61c798adf499d0b0172abb70f183b305d643d))
* **dashboard:** add Claude gateway creation fields ([#1211](https://github.com/The-Vibe-Company/armada/issues/1211)) ([cf0f0eb](https://github.com/The-Vibe-Company/armada/commit/cf0f0eb0d49c7d1f85b5c027e5ad97cd85ade5a9))
* **dashboard:** add Codex custom endpoint creation fields ([#1204](https://github.com/The-Vibe-Company/armada/issues/1204)) ([8ab8932](https://github.com/The-Vibe-Company/armada/commit/8ab8932f06c1473bc41251d2bef3a17f86516745))
* **dashboard:** add explicit Claude gateway replacement ([#1231](https://github.com/The-Vibe-Company/armada/issues/1231)) ([9dee025](https://github.com/The-Vibe-Company/armada/commit/9dee0254c4c20666a9de2a4f3c38b238e3434285))
* **dashboard:** add explicit Codex connection replacement ([#1224](https://github.com/The-Vibe-Company/armada/issues/1224)) ([b74ab9f](https://github.com/The-Vibe-Company/armada/commit/b74ab9f5d8b182a066482551f1f57949e70bd93a))
* **dashboard:** open environment and template details in a side panel ([#1154](https://github.com/The-Vibe-Company/armada/issues/1154)) ([9364a90](https://github.com/The-Vibe-Company/armada/commit/9364a904ec8c33cd95ae05ce28c76de0bcd31455))
* **models:** support Claude gateways on Modal ([#1195](https://github.com/The-Vibe-Company/armada/issues/1195)) ([eeb9d11](https://github.com/The-Vibe-Company/armada/commit/eeb9d11bb16f48e49d4d85cada6e17a8484664a0))
* **models:** support Codex custom endpoints on Modal ([#1181](https://github.com/The-Vibe-Company/armada/issues/1181)) ([6549e4c](https://github.com/The-Vibe-Company/armada/commit/6549e4c87eabaac9c1716942a9386adf8dea7b88))
* **runtime:** add digest-checked artifact bootstrap cache ([#1191](https://github.com/The-Vibe-Company/armada/issues/1191)) ([222f5b9](https://github.com/The-Vibe-Company/armada/commit/222f5b9ded737b462f01629ad62c63c299ec5039))
* **runtime:** add durable HTTPS command bridge ([#1222](https://github.com/The-Vibe-Company/armada/issues/1222)) ([eff35ea](https://github.com/The-Vibe-Company/armada/commit/eff35ea996045c3a27b49051db720c6cb2518b50))
* **runtime:** add enrolment and dial-out client mode ([#1206](https://github.com/The-Vibe-Company/armada/issues/1206)) ([da9e849](https://github.com/The-Vibe-Company/armada/commit/da9e8499b30a5b67672a6eb69e3c500da0a41ad5))
* **runtime:** add private model connection checks ([#1226](https://github.com/The-Vibe-Company/armada/issues/1226)) ([874b719](https://github.com/The-Vibe-Company/armada/commit/874b7191a8ec03b2d097f8fe2db096a05aa2bb41))
* **runtime:** add single-use enrolment and epoch fencing ([#1198](https://github.com/The-Vibe-Company/armada/issues/1198)) ([8f72df1](https://github.com/The-Vibe-Company/armada/commit/8f72df12764dd325f4919000f42282a172651f9e))
* **runtime:** build and validate the compiled Codex artifact ([#1185](https://github.com/The-Vibe-Company/armada/issues/1185)) ([5b42d33](https://github.com/The-Vibe-Company/armada/commit/5b42d331b9ec604e9cf849c97345340294fd318a))
* **runtime:** deliver commands over authenticated WebSockets ([#1236](https://github.com/The-Vibe-Company/armada/issues/1236)) ([5eba05c](https://github.com/The-Vibe-Company/armada/commit/5eba05c939e0c4c5304ab39b3a01971a5506d35c))
* **usage:** accept sealed model connection price overrides ([#1223](https://github.com/The-Vibe-Company/armada/issues/1223)) ([bb7fb2a](https://github.com/The-Vibe-Company/armada/commit/bb7fb2aecd8c05f40284c84a135c2dc5b8b1bcd9))
* **usage:** add server price table and exact token calculator ([#1184](https://github.com/The-Vibe-Company/armada/issues/1184)) ([6ba8bdd](https://github.com/The-Vibe-Company/armada/commit/6ba8bdd9e39627caf1f794d80f18e1e8f396a5d3))
* **usage:** freeze Modal session pricing at admission ([#1205](https://github.com/The-Vibe-Company/armada/issues/1205)) ([12ee1ee](https://github.com/The-Vibe-Company/armada/commit/12ee1eecfc247a61cfe7d0f519e995ead9737c5a))
* **usage:** persist frozen server turn price records ([#1240](https://github.com/The-Vibe-Company/armada/issues/1240)) ([8f51dad](https://github.com/The-Vibe-Company/armada/commit/8f51dad993f50cb48ed91c31d8545146d44881a9))
* **usage:** publish server-priced session amounts ([#1245](https://github.com/The-Vibe-Company/armada/issues/1245)) ([ac8dc0e](https://github.com/The-Vibe-Company/armada/commit/ac8dc0eb2049cd44849faef4760c879c5beb9aee))
* **usage:** retain Claude cache-write lifetimes ([#1197](https://github.com/The-Vibe-Company/armada/issues/1197)) ([10c50a4](https://github.com/The-Vibe-Company/armada/commit/10c50a4340f24b928b2690463af4d28464d6cedb))


### Bug Fixes

* **accounts:** recover subscriptions after failed launches ([#1180](https://github.com/The-Vibe-Company/armada/issues/1180)) ([7295fc0](https://github.com/The-Vibe-Company/armada/commit/7295fc0ed7d5b5beb29da8f05f2a1a317455e441))
* **dashboard:** align list columns across rows ([#1229](https://github.com/The-Vibe-Company/armada/issues/1229)) ([f798e4d](https://github.com/The-Vibe-Company/armada/commit/f798e4d26ed2bbd4d6700938de619c7af5fd0bb3))
* **dashboard:** keep panel history handoff when Back precedes hydration ([#1235](https://github.com/The-Vibe-Company/armada/issues/1235)) ([54af56f](https://github.com/The-Vibe-Company/armada/commit/54af56f418f00e92a829086157179ed0f6ca4f15))
* **dashboard:** make API keys first-class model account choices ([#1182](https://github.com/The-Vibe-Company/armada/issues/1182)) ([f9832e1](https://github.com/The-Vibe-Company/armada/commit/f9832e17a61d2d70273707a382668d6e39ca0cc2))
* **dashboard:** open routine details in shared side panel ([#1203](https://github.com/The-Vibe-Company/armada/issues/1203)) ([bcfc7fe](https://github.com/The-Vibe-Company/armada/commit/bcfc7fef88e81ece2c900c72d9c98e6df322aea3))
* **dashboard:** open tool details in shared side panel ([#1193](https://github.com/The-Vibe-Company/armada/issues/1193)) ([6764008](https://github.com/The-Vibe-Company/armada/commit/676400878bd85af7f246be5a0c57c0b5a45045ab))
* **dashboard:** open variable details in shared side panel ([#1196](https://github.com/The-Vibe-Company/armada/issues/1196)) ([936c808](https://github.com/The-Vibe-Company/armada/commit/936c80869c222ea8ca2c6a00b288695559f3b7de))
* **dashboard:** remove sidebar descriptive subtext ([#1152](https://github.com/The-Vibe-Company/armada/issues/1152)) ([1e932b5](https://github.com/The-Vibe-Company/armada/commit/1e932b5752d8571b026d23f8d7cb69a4398eda12))
* **dashboard:** restore main browser test coverage ([#1225](https://github.com/The-Vibe-Company/armada/issues/1225)) ([3acc4a5](https://github.com/The-Vibe-Company/armada/commit/3acc4a5788fc9946f23c7ae14f8c76aaa55205a4))
* **dashboard:** say a failed sandbox failed in the closed composer ([#1230](https://github.com/The-Vibe-Company/armada/issues/1230)) ([96255a4](https://github.com/The-Vibe-Company/armada/commit/96255a420e94af120f97dbfdfe9289487690e0c1))
* **dashboard:** wait for panel actionability in history e2e tests ([#1210](https://github.com/The-Vibe-Company/armada/issues/1210)) ([5b7ba1d](https://github.com/The-Vibe-Company/armada/commit/5b7ba1dd18b05e622a27ab902bbed5f5e905b5e0))
* **github:** return typed unsupported refusal for Modal refresh ([#1243](https://github.com/The-Vibe-Company/armada/issues/1243)) ([c39e3d0](https://github.com/The-Vibe-Company/armada/commit/c39e3d0176953a1bb74814b0c6d87f361c8b3217))
* **security:** bind managed REST authorization to its endpoint ([#1092](https://github.com/The-Vibe-Company/armada/issues/1092)) ([1834ad1](https://github.com/The-Vibe-Company/armada/commit/1834ad1cc85faf75b1dae263b1d4b3801d024c9a))
* **templates:** preserve launch refusals and allow account selection ([#1183](https://github.com/The-Vibe-Company/armada/issues/1183)) ([6ec329c](https://github.com/The-Vibe-Company/armada/commit/6ec329c4d9a4214bf8da85b3d8ce5ae8163f27b5))
* **usage:** adopt verified Codex resume baselines ([#1209](https://github.com/The-Vibe-Company/armada/issues/1209)) ([a79af23](https://github.com/The-Vibe-Company/armada/commit/a79af23a60536f80568d247f2ffe28ee24e536b5))
* **usage:** attribute Codex turns to the native model ([#1192](https://github.com/The-Vibe-Company/armada/issues/1192)) ([36ae3e2](https://github.com/The-Vibe-Company/armada/commit/36ae3e24e8216afb86d8336861c654284589bfe7))
* **usage:** reject unverified Claude session totals ([#1202](https://github.com/The-Vibe-Company/armada/issues/1202)) ([a534d51](https://github.com/The-Vibe-Company/armada/commit/a534d514121f979c85ac2c9dae2df67fce82ad43))
* **usage:** restore Modal journal token accounting ([#1241](https://github.com/The-Vibe-Company/armada/issues/1241)) ([04832a3](https://github.com/The-Vibe-Company/armada/commit/04832a39e4609c6e155e90af9bd16d1f7776377a))

## [2.24.0](https://github.com/The-Vibe-Company/armada/compare/v2.23.0...v2.24.0) (2026-11-12)


### Features

* **dashboard:** organize navigation into Run Library and Account ([#1155](https://github.com/The-Vibe-Company/armada/issues/1155)) ([f817ea1](https://github.com/The-Vibe-Company/armada/commit/f817ea108ac7496fd4bcd37c14ed67a71d93168c))
* **routines:** schedule calendar cron in IANA time zones ([#1159](https://github.com/The-Vibe-Company/armada/issues/1159)) ([5247edb](https://github.com/The-Vibe-Company/armada/commit/5247edb7c64f7ccacd8de1d328cae1f3e01bf99b))


### Bug Fixes

* **boat:** explain plan start limits and supplied reset timing ([#1156](https://github.com/The-Vibe-Company/armada/issues/1156)) ([96ae1c3](https://github.com/The-Vibe-Company/armada/commit/96ae1c32dcc22b7de991912be46764075981a221))
* **build:** repair build batch fixture on main ([#1158](https://github.com/The-Vibe-Company/armada/issues/1158)) ([309c735](https://github.com/The-Vibe-Company/armada/commit/309c7358cbeea079fde0f32764803b63e9bc67b5))

## [2.23.0](https://github.com/The-Vibe-Company/armada/compare/v2.22.0...v2.23.0) (2026-11-12)


### Features

* **cli:** manage routines and add bounded staging validation ([#1027](https://github.com/The-Vibe-Company/armada/issues/1027)) ([0324b7b](https://github.com/The-Vibe-Company/armada/commit/0324b7bc2d2b690a8c863b39142f1ac5cd817903))
* **dashboard:** expose scoped Armada launch access ([#1115](https://github.com/The-Vibe-Company/armada/issues/1115)) ([b800b6a](https://github.com/The-Vibe-Company/armada/commit/b800b6a81869dbcd3700580019734e3150719842))
* **dashboard:** pick launch skills and inspect installation receipts ([#1124](https://github.com/The-Vibe-Company/armada/issues/1124)) ([8384152](https://github.com/The-Vibe-Company/armada/commit/83841520dd7f1106bc6fb9e8083dc391ca92dfec))
* **dashboard:** select exact skills in template revisions ([#1146](https://github.com/The-Vibe-Company/armada/issues/1146)) ([67e684d](https://github.com/The-Vibe-Company/armada/commit/67e684d7f13293b50a6633178da25230f3142f00))
* **skills:** add scoped default pins and launch opt-out ([#1015](https://github.com/The-Vibe-Company/armada/issues/1015)) ([69fc768](https://github.com/The-Vibe-Company/armada/commit/69fc768633131dc6c57aafeee1f39f8104653293))
* **skills:** browse available Skillpack pins through the API ([#1043](https://github.com/The-Vibe-Company/armada/issues/1043)) ([0faec3c](https://github.com/The-Vibe-Company/armada/commit/0faec3c82ab57ca7e2153329fbe56428a6722eb2))
* **templates:** deliver bound secrets with CLI and dashboard support ([#1041](https://github.com/The-Vibe-Company/armada/issues/1041)) ([1048566](https://github.com/The-Vibe-Company/armada/commit/1048566817405986901827587e1a9a3f66e9aba6))


### Bug Fixes

* **api:** preserve unscoped Modal steer lifecycle refusals ([#1138](https://github.com/The-Vibe-Company/armada/issues/1138)) ([7beea54](https://github.com/The-Vibe-Company/armada/commit/7beea5489685ab1f33a6fc3f79e9db8ee2123a26))
* **auth:** require explicit MCP OAuth consent ([#1088](https://github.com/The-Vibe-Company/armada/issues/1088)) ([9de6d98](https://github.com/The-Vibe-Company/armada/commit/9de6d9882b4350f1287207924570521d3b59b502))
* **boat:** preserve allocation refusals and safe diagnostics ([#1149](https://github.com/The-Vibe-Company/armada/issues/1149)) ([bb0d3ef](https://github.com/The-Vibe-Company/armada/commit/bb0d3efdfce5ac07a3d9ab83ebd93d18a2a3327a))
* **boat:** refuse quiescence on unknown conversation activity ([#1130](https://github.com/The-Vibe-Company/armada/issues/1130)) ([c164ab9](https://github.com/The-Vibe-Company/armada/commit/c164ab9c5a9e432eaaf5da5a5ae4d47f31fb0053))
* **boat:** reject observations for a different sandbox ([#1121](https://github.com/The-Vibe-Company/armada/issues/1121)) ([abada36](https://github.com/The-Vibe-Company/armada/commit/abada362987c9bfcbf5533ef15577f39b383fa77))
* **boat:** tolerate invalid optional stop timestamps ([#1135](https://github.com/The-Vibe-Company/armada/issues/1135)) ([35a6b3d](https://github.com/The-Vibe-Company/armada/commit/35a6b3d1f13adbd1c7d70dff8e38cba6071137a2))
* **boat:** verify ambiguous lifetime extension acknowledgements ([#1132](https://github.com/The-Vibe-Company/armada/issues/1132)) ([fa408f1](https://github.com/The-Vibe-Company/armada/commit/fa408f13d1e1b5e230b3a8768a48c626077e51c9))
* **ci:** guard migration version uniqueness and ordering ([#1039](https://github.com/The-Vibe-Company/armada/issues/1039)) ([be3cb81](https://github.com/The-Vibe-Company/armada/commit/be3cb813f001a6dec69b18addbfdc9035c49312a))
* **cli:** recognize safe short help for variables and secrets ([#1147](https://github.com/The-Vibe-Company/armada/issues/1147)) ([5128869](https://github.com/The-Vibe-Company/armada/commit/51288696e042fda6e591ee7cf8a46c6547d46fcd))
* **dashboard:** align cost details and audit page consistency ([#1129](https://github.com/The-Vibe-Company/armada/issues/1129)) ([f89e651](https://github.com/The-Vibe-Company/armada/commit/f89e651ab8546eb43cdac3d48a7929c5c1c72b64))
* **dashboard:** bound control requests without flattening contracts ([#1064](https://github.com/The-Vibe-Company/armada/issues/1064)) ([9911e6e](https://github.com/The-Vibe-Company/armada/commit/9911e6e2e82ef0b0750f231505f61bcd8ac89e31))
* **dashboard:** confirm destructive Settings actions ([#1044](https://github.com/The-Vibe-Company/armada/issues/1044)) ([7a18c31](https://github.com/The-Vibe-Company/armada/commit/7a18c31293ba8687b713e363c533a4597d5468bb))
* **dashboard:** link templates to their launch ingredients ([#1143](https://github.com/The-Vibe-Company/armada/issues/1143)) ([6c2d167](https://github.com/The-Vibe-Company/armada/commit/6c2d167fca4a07b673aac0c000c893e851a720c3))
* **dashboard:** recover failed chat reads and stop after access loss ([#1102](https://github.com/The-Vibe-Company/armada/issues/1102)) ([7e33825](https://github.com/The-Vibe-Company/armada/commit/7e338257f9bb94453700ed691729676c7ee8e283))
* **dashboard:** report landing clipboard failures ([#1126](https://github.com/The-Vibe-Company/armada/issues/1126)) ([368423d](https://github.com/The-Vibe-Company/armada/commit/368423dcb1d5d1db3fd5bc48982f25e67116639f))
* **dashboard:** show how navigation building blocks fit together ([#1040](https://github.com/The-Vibe-Company/armada/issues/1040)) ([0c92ba8](https://github.com/The-Vibe-Company/armada/commit/0c92ba86048b25f86ef5110d2cd354e3265e149d))
* **dashboard:** simplify account forms and focus sign-in errors ([#1122](https://github.com/The-Vibe-Company/armada/issues/1122)) ([10d8824](https://github.com/The-Vibe-Company/armada/commit/10d8824276b80675e5cd7661f89326eed722b34e))
* **dashboard:** standardize command palette controls ([#1119](https://github.com/The-Vibe-Company/armada/issues/1119)) ([5d59daa](https://github.com/The-Vibe-Company/armada/commit/5d59daad3734407f2571a256cdc1d97bcd5054e5))
* **db:** give the routines migration its own version ([#1029](https://github.com/The-Vibe-Company/armada/issues/1029)) ([9bee25c](https://github.com/The-Vibe-Company/armada/commit/9bee25cd66c5ef09dab3e71c6688317b5eb4137a))
* **docs:** deliver reviewed Armada recovery guidance ([#1098](https://github.com/The-Vibe-Company/armada/issues/1098)) ([710daa0](https://github.com/The-Vibe-Company/armada/commit/710daa026a53234d83e9759260f86b65b27843a6))
* **github:** distinguish validation outages from corrupt credentials ([#1139](https://github.com/The-Vibe-Company/armada/issues/1139)) ([04ed1b3](https://github.com/The-Vibe-Company/armada/commit/04ed1b3d41af4f117d165a07c30ca8c9fe858890))
* **github:** recover a published token after refresh contention ([#1061](https://github.com/The-Vibe-Company/armada/issues/1061)) ([2bc99f1](https://github.com/The-Vibe-Company/armada/commit/2bc99f1bda37be1f6309d7047fdd71a2ffd3b737))
* **ios:** ignore stale conversation reads on slow networks ([#1120](https://github.com/The-Vibe-Company/armada/issues/1120)) ([a008cb5](https://github.com/The-Vibe-Company/armada/commit/a008cb5eedd9842f17127f5426fb3e51d5117689))
* **ios:** improve large-text readability and link contrast ([#1131](https://github.com/The-Vibe-Company/armada/issues/1131)) ([ecef848](https://github.com/The-Vibe-Company/armada/commit/ecef8481e476c791f08ccac17a1412a257d0093b))
* **ios:** reuse rendered conversations between opens ([#1077](https://github.com/The-Vibe-Company/armada/issues/1077)) ([2d63d7e](https://github.com/The-Vibe-Company/armada/commit/2d63d7e1b1a956b04271d13ee81b0b1c72a5bcfd))
* **mcp:** preserve scoped golden build warnings ([#1074](https://github.com/The-Vibe-Company/armada/issues/1074)) ([973f300](https://github.com/The-Vibe-Company/armada/commit/973f3007dd0a808ff5ce1834d7fab86cf2c2a304))
* **sandbox:** align Modal scope for Armada access parents ([#1151](https://github.com/The-Vibe-Company/armada/issues/1151)) ([5c82ad3](https://github.com/The-Vibe-Company/armada/commit/5c82ad33b420f3b63b3cf8894df0f0df1932a110))
* **security:** enforce bounded server ingress ([#1093](https://github.com/The-Vibe-Company/armada/issues/1093)) ([860a48e](https://github.com/The-Vibe-Company/armada/commit/860a48e72a9abf86cef34df557bd542faa9488fe))
* **server:** bound control bodies and classify token failures ([#1085](https://github.com/The-Vibe-Company/armada/issues/1085)) ([a592e6f](https://github.com/The-Vibe-Company/armada/commit/a592e6fa370b6120eb004a5348a56da94a98e55b))
* **server:** bound fresh Supabase identity verification ([#1091](https://github.com/The-Vibe-Company/armada/issues/1091)) ([29d601a](https://github.com/The-Vibe-Company/armada/commit/29d601abf05bcf32acba68923502492238e779f6))
* **server:** bound outstanding provider lifecycle observations ([#1117](https://github.com/The-Vibe-Company/armada/issues/1117)) ([6848f68](https://github.com/The-Vibe-Company/armada/commit/6848f68d09b42dd27e8e030f1fc1b791a6723108))
* **server:** fence late observations after lease expiry ([#1118](https://github.com/The-Vibe-Company/armada/issues/1118)) ([257afc4](https://github.com/The-Vibe-Company/armada/commit/257afc472666da44ff72a09f9bf2093c42ddfa0e))
* **server:** gate boot and readiness on required schema version ([#1142](https://github.com/The-Vibe-Company/armada/issues/1142)) ([f0ce88f](https://github.com/The-Vibe-Company/armada/commit/f0ce88f234e46330fcc70ba98d19acee85a1b7e1))
* **server:** preserve safe launch error details over MCP-to-HTTP ([#1080](https://github.com/The-Vibe-Company/armada/issues/1080)) ([ae25d2c](https://github.com/The-Vibe-Company/armada/commit/ae25d2c577a008c3232b6424ff1d74fa60fbbd3a))
* **server:** report removed-owner cleanup blockage ([#1090](https://github.com/The-Vibe-Company/armada/issues/1090)) ([7bfff29](https://github.com/The-Vibe-Company/armada/commit/7bfff290b3d180022e1710ab488d3835e29f75b1))
* **staging:** diagnose scoped access launch refusals ([#1136](https://github.com/The-Vibe-Company/armada/issues/1136)) ([b8e6a9f](https://github.com/The-Vibe-Company/armada/commit/b8e6a9f83aa97adc8a3a29813a794e70639022b1))
* **tests:** distinguish portable and native runtime artifacts ([#1150](https://github.com/The-Vibe-Company/armada/issues/1150)) ([920a597](https://github.com/The-Vibe-Company/armada/commit/920a5976915b44e9cc18dc7d581d6eaff00d8286))
* **usage:** match Boat Codex input framing and explain missing counters ([#1016](https://github.com/The-Vibe-Company/armada/issues/1016)) ([58e8aa0](https://github.com/The-Vibe-Company/armada/commit/58e8aa076bf5b1474cf749743443c6f7d41ec080))


### Performance Improvements

* **api:** separate dispatch scaffolding from handler timing ([#1144](https://github.com/The-Vibe-Company/armada/issues/1144)) ([a39123c](https://github.com/The-Vibe-Company/armada/commit/a39123c3672bba171d15eef8b98eb1260a3d02f4))
* **ios:** reduce repeated copying in streamed history projection ([#1134](https://github.com/The-Vibe-Company/armada/issues/1134)) ([630f5e7](https://github.com/The-Vibe-Company/armada/commit/630f5e73ce1410aac4d44574fe5a2794886d00e0))
* **modal:** avoid duplicate pre-preparation runner health probe ([#1046](https://github.com/The-Vibe-Company/armada/issues/1046)) ([a8d9961](https://github.com/The-Vibe-Company/armada/commit/a8d996186f3d1dabbfd82e510e4d79dd19f9623d))

## [2.22.0](https://github.com/The-Vibe-Company/armada/compare/v2.21.0...v2.22.0) (2026-11-11)


### Features

* **routines:** schedule owner-scoped template launches ([#1014](https://github.com/The-Vibe-Company/armada/issues/1014)) ([0cea355](https://github.com/The-Vibe-Company/armada/commit/0cea355ab3b73d81b9e6d82f7bf6af20ec3cc636))


### Bug Fixes

* **dashboard:** keep Sandbox toolbar sort paired at every width ([#1018](https://github.com/The-Vibe-Company/armada/issues/1018)) ([72a16ce](https://github.com/The-Vibe-Company/armada/commit/72a16ce152c58627203c85b86452dfc4463703bf))
* **ios:** preserve server explanations in sandbox and auth failures ([#1021](https://github.com/The-Vibe-Company/armada/issues/1021)) ([3a6166d](https://github.com/The-Vibe-Company/armada/commit/3a6166dcb931d2b392bd3454815c03931b6d6148))
* **models:** refuse unhonoured Claude Fable selection on Boat ([#866](https://github.com/The-Vibe-Company/armada/issues/866)) ([f469e46](https://github.com/The-Vibe-Company/armada/commit/f469e462b3bb89c80474138bd32aadceb9bd782d))
* **test:** isolate Git credential tests from managed host credentials ([#1024](https://github.com/The-Vibe-Company/armada/issues/1024)) ([fc6b3ed](https://github.com/The-Vibe-Company/armada/commit/fc6b3ed652b761ea6fdfbe647e5ddaa960f7b866))

## [2.21.0](https://github.com/The-Vibe-Company/armada/compare/v2.20.0...v2.21.0) (2026-11-11)


### Features

* **cli:** recommend public skills without network checks ([#988](https://github.com/The-Vibe-Company/armada/issues/988)) ([c910fcb](https://github.com/The-Vibe-Company/armada/commit/c910fcb6bf8ff96f683d1cd119b97b684a84c11d))
* **routines:** add paused routine configuration API ([#1011](https://github.com/The-Vibe-Company/armada/issues/1011)) ([4a0a330](https://github.com/The-Vibe-Company/armada/commit/4a0a33096bee87b9cd74412dc8191997f76a2d43))
* **sandbox:** accept private Skillpack launch pins ([#999](https://github.com/The-Vibe-Company/armada/issues/999)) ([c655b89](https://github.com/The-Vibe-Company/armada/commit/c655b894fd095fad7a94b9eae917d90d69843e79))
* **sandbox:** opt into scoped Armada access ([#1002](https://github.com/The-Vibe-Company/armada/issues/1002)) ([63c3a94](https://github.com/The-Vibe-Company/armada/commit/63c3a943176f45a503231804f6e2ef1eba5c8d0f))
* **skill:** document the Armada sandbox CLI with drift checks ([#1003](https://github.com/The-Vibe-Company/armada/issues/1003)) ([b0893fb](https://github.com/The-Vibe-Company/armada/commit/b0893fb2fced1327f399999bd98f26cf46661317))
* **skillpack:** expose connection readiness and propose one-click consent ([#1012](https://github.com/The-Vibe-Company/armada/issues/1012)) ([8278b6e](https://github.com/The-Vibe-Company/armada/commit/8278b6e0c8a27f09b608f3f53c0c98521f78c91f))
* **templates:** retain skill installation evidence ([#1009](https://github.com/The-Vibe-Company/armada/issues/1009)) ([51cdf91](https://github.com/The-Vibe-Company/armada/commit/51cdf91cc022b4b30b78b0cf48a6c78f66d79f18))


### Bug Fixes

* **ci:** pre-bake Dashboard e2e system dependencies ([#998](https://github.com/The-Vibe-Company/armada/issues/998)) ([8fbaca8](https://github.com/The-Vibe-Company/armada/commit/8fbaca8cfefc0c18e7e2525541121c726742f04f))
* **cli:** drain log backlogs without polling delays ([#981](https://github.com/The-Vibe-Company/armada/issues/981)) ([5cde1ae](https://github.com/The-Vibe-Company/armada/commit/5cde1ae4f38c02e56186ae79eb4ed60189486530))
* **cli:** explain sandbox failures with safe recovery guidance ([#996](https://github.com/The-Vibe-Company/armada/issues/996)) ([8582f05](https://github.com/The-Vibe-Company/armada/commit/8582f058b7f4cead3a3c7e97c1e6ca054b78a92f))
* **dashboard:** rebuild Sandboxes filters and responsive design ([#1010](https://github.com/The-Vibe-Company/armada/issues/1010)) ([a7c8a71](https://github.com/The-Vibe-Company/armada/commit/a7c8a711eb9de429e6b75316aa70cad5fbfed302))
* **dashboard:** standardize Build controls and detail layout ([#1004](https://github.com/The-Vibe-Company/armada/issues/1004)) ([fd5028c](https://github.com/The-Vibe-Company/armada/commit/fd5028c4f33834b45ef6f2468e2a05bae43b97ec))
* **deploy:** allow Railway time to drain admitted work ([#990](https://github.com/The-Vibe-Company/armada/issues/990)) ([3871c72](https://github.com/The-Vibe-Company/armada/commit/3871c72cb6480244d22073e386823479fc156089))
* **ios:** explain sandbox launch credential failures ([#974](https://github.com/The-Vibe-Company/armada/issues/974)) ([64c7fd0](https://github.com/The-Vibe-Company/armada/commit/64c7fd0e6c36744b921a61b680531e521f033c45))
* **ios:** preserve unconfirmed sandbox sends across relaunch ([#992](https://github.com/The-Vibe-Company/armada/issues/992)) ([9a5d060](https://github.com/The-Vibe-Company/armada/commit/9a5d060d0e07266be2d184909d531a967ab64d92))
* **runtime:** detect unstartable Boat harnesses and explain startup failures ([#967](https://github.com/The-Vibe-Company/armada/issues/967)) ([1d6fd31](https://github.com/The-Vibe-Company/armada/commit/1d6fd31164c5512c447abb132ac4932e842f758a))
* **sandbox:** converge Boat stops without replaying lifecycle work ([#995](https://github.com/The-Vibe-Company/armada/issues/995)) ([cffe544](https://github.com/The-Vibe-Company/armada/commit/cffe54441b2b7eed66586a83e34849ec812e1519))
* **server:** drain admitted requests on process termination ([#975](https://github.com/The-Vibe-Company/armada/issues/975)) ([b234d3e](https://github.com/The-Vibe-Company/armada/commit/b234d3effc900b5b618db7ec95d35fc5294ed44c))
* **server:** report database unavailability in runtime readiness ([#991](https://github.com/The-Vibe-Company/armada/issues/991)) ([6bb9416](https://github.com/The-Vibe-Company/armada/commit/6bb9416d5feb9f91aa6c3b4f1bacf03e50c1ed4e))
* **templates:** preserve launch receipts across publication failures ([#1000](https://github.com/The-Vibe-Company/armada/issues/1000)) ([03b287d](https://github.com/The-Vibe-Company/armada/commit/03b287d593fa943eea9693eb2a6968283beac25c))
* **usage:** restore session token display and cache-write costs ([#927](https://github.com/The-Vibe-Company/armada/issues/927)) ([07ff101](https://github.com/The-Vibe-Company/armada/commit/07ff1015a7680c1db31a30068ef730ddf33a3f66))


### Performance Improvements

* **dashboard:** avoid quadratic legacy chat chunk accumulation ([#982](https://github.com/The-Vibe-Company/armada/issues/982)) ([45583b8](https://github.com/The-Vibe-Company/armada/commit/45583b812e66342ca307569c75adc78f1fae7208))
* remove redundant provider work from sandbox reads ([#1013](https://github.com/The-Vibe-Company/armada/issues/1013)) ([22a901f](https://github.com/The-Vibe-Company/armada/commit/22a901f8eed66d770e26936dd0334b0f77bf778d))

## [2.20.0](https://github.com/The-Vibe-Company/armada/compare/v2.19.0...v2.20.0) (2026-11-11)


### Features

* **cli:** create, publish and launch templates ([#950](https://github.com/The-Vibe-Company/armada/issues/950)) ([61e9379](https://github.com/The-Vibe-Company/armada/commit/61e93793ef5fffd8e8f0542f693ada6e897ad88d))
* **cli:** manage variables and write-only secrets ([#937](https://github.com/The-Vibe-Company/armada/issues/937)) ([05e6366](https://github.com/The-Vibe-Company/armada/commit/05e63660c540edb6b0478d0389c67dbb763428c7))
* **dashboard:** add and replace the Skillpack key in Build &gt; Skills ([#961](https://github.com/The-Vibe-Company/armada/issues/961)) ([6b2cffa](https://github.com/The-Vibe-Company/armada/commit/6b2cffa3d358cd60748a97219164d4204ddc4fbd))
* **dashboard:** Build &gt; Templates page and launch from a template ([#951](https://github.com/The-Vibe-Company/armada/issues/951)) ([5ab0acd](https://github.com/The-Vibe-Company/armada/commit/5ab0acd872e24f92be9561266d51c38713a198e3))
* **dashboard:** Build &gt; Variables page for variables and write-only secrets ([#939](https://github.com/The-Vibe-Company/armada/issues/939)) ([b81d398](https://github.com/The-Vibe-Company/armada/commit/b81d3988e6c73981775d7cd15af30d74b2a6146f))
* **golden:** install the inert Armada helper with a verified receipt ([#928](https://github.com/The-Vibe-Company/armada/issues/928)) ([d3439cb](https://github.com/The-Vibe-Company/armada/commit/d3439cb29752c323cd4f92ceee6fca70bba31264))
* **secrets:** gate secret-tainted sandbox preservation and reuse ([#958](https://github.com/The-Vibe-Company/armada/issues/958)) ([fca5f6b](https://github.com/The-Vibe-Company/armada/commit/fca5f6b199c9a891409ed6f29c59d5da9d9b794b))
* **skillpack:** accept any valid Skillpack key ([#965](https://github.com/The-Vibe-Company/armada/issues/965)) ([251df48](https://github.com/The-Vibe-Company/armada/commit/251df487da7fcd4959fc3025a14a0355c13409ce))
* **templates:** add launch preset revisions and shared API ([#938](https://github.com/The-Vibe-Company/armada/issues/938)) ([e9737b1](https://github.com/The-Vibe-Company/armada/commit/e9737b116d6a327241fa53a82452aa9512df04ca))


### Bug Fixes

* **cli:** include variable values in explicit JSON reads ([#945](https://github.com/The-Vibe-Company/armada/issues/945)) ([44b6d64](https://github.com/The-Vibe-Company/armada/commit/44b6d64e021436c19e9060ea8c02a1258bb4639f))
* **deploy:** recover from database admission pressure at boot ([#924](https://github.com/The-Vibe-Company/armada/issues/924)) ([0da44a3](https://github.com/The-Vibe-Company/armada/commit/0da44a3e1547a5778c0b1ec88587f416da4ab6fb))
* **github:** diagnose early shared token rotation ([#953](https://github.com/The-Vibe-Company/armada/issues/953)) ([320d61b](https://github.com/The-Vibe-Company/armada/commit/320d61bec04617535b857e68088c7ff974b628ff))
* **github:** repair legacy Boat token hydration ([#925](https://github.com/The-Vibe-Company/armada/issues/925)) ([94f41a8](https://github.com/The-Vibe-Company/armada/commit/94f41a82d893fef3ae457272819604ac4c862c8f))
* **golden:** correct Boat snapshot names and report safe refusals ([#932](https://github.com/The-Vibe-Company/armada/issues/932)) ([2a56383](https://github.com/The-Vibe-Company/armada/commit/2a5638363a7fddfa79056c5b4c0c1b2752c1366f))
* **ios:** decode 2.19 orchestrator receipts and explain create failures ([#943](https://github.com/The-Vibe-Company/armada/issues/943)) ([67cb7dd](https://github.com/The-Vibe-Company/armada/commit/67cb7dd44e596815f7f93b7f12ee08c530a2b18b))
* **ios:** never fail to decode when the server adds a state, reason or kind ([#963](https://github.com/The-Vibe-Company/armada/issues/963)) ([f62b645](https://github.com/The-Vibe-Company/armada/commit/f62b645601729d3f397b2c2d8e03f67f27c90b39))
* **orchestrators:** preserve busy account refusal before allocation ([#959](https://github.com/The-Vibe-Company/armada/issues/959)) ([faa8d04](https://github.com/The-Vibe-Company/armada/commit/faa8d049be26167700b54e56c07130c80ba34339))
* **orchestrator:** wait for requested skills before reporting ready ([#946](https://github.com/The-Vibe-Company/armada/issues/946)) ([dd44317](https://github.com/The-Vibe-Company/armada/commit/dd44317d9feae557b23497ca40e6d5185cc14b2b))
* **sandbox:** trace work-preservation attempts and stop ordering ([#929](https://github.com/The-Vibe-Company/armada/issues/929)) ([378cbd0](https://github.com/The-Vibe-Company/armada/commit/378cbd04f1df454f6324c03d30bb00a1b1a8a8e7))
* **templates:** report unavailable model accounts at launch ([#960](https://github.com/The-Vibe-Company/armada/issues/960)) ([3477e1c](https://github.com/The-Vibe-Company/armada/commit/3477e1cf7003a53befe9a69f47126756df5d200a))
* **vault:** answer a readable conflict when a revoked name is reused ([#940](https://github.com/The-Vibe-Company/armada/issues/940)) ([b6144c3](https://github.com/The-Vibe-Company/armada/commit/b6144c386ba1a9cc0485f2aee6db78063484f415))

## [2.19.0](https://github.com/The-Vibe-Company/armada/compare/v2.18.0...v2.19.0) (2026-11-11)


### Features

* **orchestrators:** manage coordinator MCP connections ([#806](https://github.com/The-Vibe-Company/armada/issues/806)) ([68cc809](https://github.com/The-Vibe-Company/armada/commit/68cc80917af35599863c1d82f3372acf6e1bb25a))
* **vault:** add readable variables and write-only application secrets ([#921](https://github.com/The-Vibe-Company/armada/issues/921)) ([4ce8a6b](https://github.com/The-Vibe-Company/armada/commit/4ce8a6b9b0535f92c8950b9e5689e427a3714721))


### Bug Fixes

* **boat:** retry preservation exec while compute becomes ready ([#915](https://github.com/The-Vibe-Company/armada/issues/915)) ([545b6d2](https://github.com/The-Vibe-Company/armada/commit/545b6d25ac48f0a5c0e6d317d3e91523daa29feb))
* **dashboard:** create an environment in a dialog, not a side panel ([#901](https://github.com/The-Vibe-Company/armada/issues/901)) ([dcd0749](https://github.com/The-Vibe-Company/armada/commit/dcd07495b033f335ee99ddfddadf546738402122))
* **github:** forward credential refresh through dashboard proxy ([#911](https://github.com/The-Vibe-Company/armada/issues/911)) ([1bfd0df](https://github.com/The-Vibe-Company/armada/commit/1bfd0dfba5b96af9f3bf1b06255c0a20e2aba28e))
* **golden:** surface Boat payment refusals without phantom recovery ([#919](https://github.com/The-Vibe-Company/armada/issues/919)) ([420f3bd](https://github.com/The-Vibe-Company/armada/commit/420f3bd67dba529afbe5a94afa26502b5d78e141))
* **launch:** delay and log ownership retry outcomes ([#913](https://github.com/The-Vibe-Company/armada/issues/913)) ([276a2f0](https://github.com/The-Vibe-Company/armada/commit/276a2f0caf6c51d1c4b155e1629cf4a8d02ba14b))
* **skillpack:** authorize the private install key on Modal without root login ([#930](https://github.com/The-Vibe-Company/armada/issues/930)) ([cccdaa4](https://github.com/The-Vibe-Company/armada/commit/cccdaa461d47c9dcb0515d94d4c6ff4e6596f6ef))
* **skillpack:** diagnose Modal private SSH transport and settle failed creates ([#916](https://github.com/The-Vibe-Company/armada/issues/916)) ([a2fc32e](https://github.com/The-Vibe-Company/armada/commit/a2fc32ea99c8e425bc286d2bf9b3ef6d54b95e0d))

## [2.18.0](https://github.com/The-Vibe-Company/armada/compare/v2.17.0...v2.18.0) (2026-11-10)


### Features

* **ci:** gate release-only production on exact-commit staging smoke ([#828](https://github.com/The-Vibe-Company/armada/issues/828)) ([494dd08](https://github.com/The-Vibe-Company/armada/commit/494dd081bd72c1b68961e153f2c870fc53a0f541))
* **dashboard:** show what each sandbox cost ([#894](https://github.com/The-Vibe-Company/armada/issues/894)) ([fcdd162](https://github.com/The-Vibe-Company/armada/commit/fcdd162d7ae821ece04290b38e3a25d561437cd2))
* **orchestrators:** select a public Skillpack skill at create ([#839](https://github.com/The-Vibe-Company/armada/issues/839)) ([969bcb0](https://github.com/The-Vibe-Company/armada/commit/969bcb0d4341361ebd95ad7a88d712c09c6e3ba2))
* **sandbox:** install pinned Skillpack skills at launch ([#869](https://github.com/The-Vibe-Company/armada/issues/869)) ([eab5f64](https://github.com/The-Vibe-Company/armada/commit/eab5f64af09009fec617381abe6c30f2ace67110))


### Bug Fixes

* **api:** preserve message text across history page boundaries ([#820](https://github.com/The-Vibe-Company/armada/issues/820)) ([0229761](https://github.com/The-Vibe-Company/armada/commit/0229761f33a3ae6cc5ef4489ea994204156c75d2))
* **dashboard:** add a tool through a dialog and one services section ([#900](https://github.com/The-Vibe-Company/armada/issues/900)) ([c9c8970](https://github.com/The-Vibe-Company/armada/commit/c9c8970634e889f31445ea61688e9fd55e459a3c))
* **github:** preserve launch lifetime and repair running sandbox access ([#881](https://github.com/The-Vibe-Company/armada/issues/881)) ([4355878](https://github.com/The-Vibe-Company/armada/commit/4355878b46f8df8a19cdb55cdd8688c722b6ca62))
* **ios:** send a follow-up after the turn finished as a new message, not a steer ([#853](https://github.com/The-Vibe-Company/armada/issues/853)) ([2fce2ef](https://github.com/The-Vibe-Company/armada/commit/2fce2ef6bc993d0516e1642f3f0ca42f198b8270))
* **ios:** sort orchestrators and sandboxes by status, then newest first ([#850](https://github.com/The-Vibe-Company/armada/issues/850)) ([c51a807](https://github.com/The-Vibe-Company/armada/commit/c51a8072fc665b0673d9614d68cdba50cf53aaf4))
* **launch:** retry intermittent repository ownership refusal once ([#893](https://github.com/The-Vibe-Company/armada/issues/893)) ([35bfb18](https://github.com/The-Vibe-Company/armada/commit/35bfb180820716f5ea1c5c82342a0ece37feb396))
* **models:** report observed turn models honestly ([#891](https://github.com/The-Vibe-Company/armada/issues/891)) ([768ee87](https://github.com/The-Vibe-Company/armada/commit/768ee87cbde3a317dcc9618b474db042d2d860a0))
* **orchestrators:** refuse steer when no turn is running ([#848](https://github.com/The-Vibe-Company/armada/issues/848)) ([140589f](https://github.com/The-Vibe-Company/armada/commit/140589f51e5647a589c05b000bfca84ac20cb60a))
* **sandbox:** allow lifetime extensions through the public API ([#888](https://github.com/The-Vibe-Company/armada/issues/888)) ([0c2cb7f](https://github.com/The-Vibe-Company/armada/commit/0c2cb7f39b8f421a4bd28ee34f5c6d285fa691cd))
* **sandbox:** make stop preservation failures actionable ([#903](https://github.com/The-Vibe-Company/armada/issues/903)) ([946d568](https://github.com/The-Vibe-Company/armada/commit/946d5685768ba9f0377f4fa21ac8c318ec1d67ac))
* **skillpack:** diagnose private install failures and settle failed creates ([#899](https://github.com/The-Vibe-Company/armada/issues/899)) ([5189abe](https://github.com/The-Vibe-Company/armada/commit/5189abe0a09656d10ea8688c54a1413fdbba4a90))
* **usage:** record per-sandbox token usage from real harness streams ([#889](https://github.com/The-Vibe-Company/armada/issues/889)) ([4a6fb4c](https://github.com/The-Vibe-Company/armada/commit/4a6fb4cdba2ed239f441b6679915e9a6e3abacd9))


### Reverts

* **skills:** restore ship-pr-dev exactly before [#831](https://github.com/The-Vibe-Company/armada/issues/831) ([#845](https://github.com/The-Vibe-Company/armada/issues/845)) ([c686530](https://github.com/The-Vibe-Company/armada/commit/c68653051f8941acd78426d3d15eb1634827551f))

## [2.17.0](https://github.com/The-Vibe-Company/armada/compare/v2.16.0...v2.17.0) (2026-11-10)


### Features

* **api:** delete stopped standalone sandboxes ([#772](https://github.com/The-Vibe-Company/armada/issues/772)) ([b955974](https://github.com/The-Vibe-Company/armada/commit/b9559741b59b549d0e8a467f8f9e0002c04178d5))
* **api:** page conversation history from the end ([#814](https://github.com/The-Vibe-Company/armada/issues/814)) ([5966f90](https://github.com/The-Vibe-Company/armada/commit/5966f90c567702553b2a8349f5defb7c00690a7e))
* **api:** report runtime and token usage per sandbox ([#773](https://github.com/The-Vibe-Company/armada/issues/773)) ([3f1b592](https://github.com/The-Vibe-Company/armada/commit/3f1b592c42ca82fd4a139f20d8dc8e1b6f2abad0))
* **ci:** publish the iOS app to TestFlight automatically ([#807](https://github.com/The-Vibe-Company/armada/issues/807)) ([2eff502](https://github.com/The-Vibe-Company/armada/commit/2eff5024f2ccf0b868dd22ff3e08f3021a294b49))
* **dashboard:** a design pass that makes the dashboard feel like one product ([#758](https://github.com/The-Vibe-Company/armada/issues/758)) ([e8dbb31](https://github.com/The-Vibe-Company/armada/commit/e8dbb31dff581050f0e9dee29cd35ce0c94801f5))
* **dashboard:** design pass on the launch form, credentials, goldens and organization screens ([#783](https://github.com/The-Vibe-Company/armada/issues/783)) ([6c4df96](https://github.com/The-Vibe-Company/armada/commit/6c4df962f8aac85e6d88da2d2f1d80372979b796))
* **dashboard:** rebuild the Build section around what you can launch ([#810](https://github.com/The-Vibe-Company/armada/issues/810)) ([ee38546](https://github.com/The-Vibe-Company/armada/commit/ee385461007aefdd50cfd44c64a45ae835699b16))
* **dashboard:** rename Credentials to Harness and make it only about subscriptions ([#809](https://github.com/The-Vibe-Company/armada/issues/809)) ([75c6cb6](https://github.com/The-Vibe-Company/armada/commit/75c6cb6c5aa2e255805ffbe2f90c53d51783d013))
* **dashboard:** rework the fleet board so it only shows what needs a decision ([#811](https://github.com/The-Vibe-Company/armada/issues/811)) ([34854e3](https://github.com/The-Vibe-Company/armada/commit/34854e34688a96bc94070f91bc4e6c36dd01f630))
* **dashboard:** show the ready / blocked task outcome on the fleet board and sandbox list ([#775](https://github.com/The-Vibe-Company/armada/issues/775)) ([9d7d76e](https://github.com/The-Vibe-Company/armada/commit/9d7d76ea2ead21a9bb9e2114f6a46123a71ac0f0))
* **dashboard:** toasts for action outcomes ([#789](https://github.com/The-Vibe-Company/armada/issues/789)) ([087d670](https://github.com/The-Vibe-Company/armada/commit/087d6702d28eade33d4f463f97e938dad19ec475))
* **ios:** orchestrators on the phone: list, create, converse, stop, resume, recover ([#756](https://github.com/The-Vibe-Company/armada/issues/756)) ([335296f](https://github.com/The-Vibe-Company/armada/commit/335296f7158fdcb1ed349f81b55bd55d906dbc48))


### Bug Fixes

* **api:** distinguish credential refusal and launch outages ([#774](https://github.com/The-Vibe-Company/armada/issues/774)) ([aed5298](https://github.com/The-Vibe-Company/armada/commit/aed5298a8ac4f85e8d1669f042f9ce9d99a4fc1f))
* **ci:** match Railway staging deployment smoke environment ([#793](https://github.com/The-Vibe-Company/armada/issues/793)) ([8d6315c](https://github.com/The-Vibe-Company/armada/commit/8d6315cf87ef7d10cfec47d955809d0e204bad04)), closes [#790](https://github.com/The-Vibe-Company/armada/issues/790)
* **ci:** prevent skipped deployments from evicting staging smoke ([#800](https://github.com/The-Vibe-Company/armada/issues/800)) ([a16e435](https://github.com/The-Vibe-Company/armada/commit/a16e4352577ef451b310e3623fb9db26bf45dba0))
* **ci:** wait for smoke sandbox readiness and confirm cleanup ([#788](https://github.com/The-Vibe-Company/armada/issues/788)) ([44f91ed](https://github.com/The-Vibe-Company/armada/commit/44f91ed261f009ebd3597bd68d7143268eaf22e8))
* **cli:** allow slow lifecycle mutations and explain timeouts ([#795](https://github.com/The-Vibe-Company/armada/issues/795)) ([6987a60](https://github.com/The-Vibe-Company/armada/commit/6987a60e8001aa0da2f420d2d62284d20bb5aea6))
* **ios:** create an orchestrator from the phone with the real form ([#817](https://github.com/The-Vibe-Company/armada/issues/817)) ([d7818cb](https://github.com/The-Vibe-Company/armada/commit/d7818cb39ba36da3337e5d4f212c7c3d15d7a68a))
* **ios:** open a conversation in one read, history after, from memory on return ([#816](https://github.com/The-Vibe-Company/armada/issues/816)) ([3c735e9](https://github.com/The-Vibe-Company/armada/commit/3c735e9b126d804fb5b6e2c12ab12835ac13bfdb))
* **modal:** bound ordinary stop checkpoint recovery ([#784](https://github.com/The-Vibe-Company/armada/issues/784)) ([592721c](https://github.com/The-Vibe-Company/armada/commit/592721cc7bc634bef3ad8fefe053018207989d18))
* **orchestrators:** align Boat parent requests with ordinary sandboxes ([#780](https://github.com/The-Vibe-Company/armada/issues/780)) ([5f6caf0](https://github.com/The-Vibe-Company/armada/commit/5f6caf09a68f75620e11ba2f9b2ec58d4ea1ed3c))
* **orchestrators:** recover Boat Claude conversations after stop ([#786](https://github.com/The-Vibe-Company/armada/issues/786)) ([5df392c](https://github.com/The-Vibe-Company/armada/commit/5df392c1beed6e957be9f6451de77de1ecefdc19))
* **orchestrators:** repair Boat parent lifecycle in production ([#764](https://github.com/The-Vibe-Company/armada/issues/764)) ([6d558ab](https://github.com/The-Vibe-Company/armada/commit/6d558abc45dd730d0fdc19e3f30ef6ff70d06b40))
* **orchestrators:** scope privileged checkpoint writers by ownership ([#765](https://github.com/The-Vibe-Company/armada/issues/765)) ([1e04699](https://github.com/The-Vibe-Company/armada/commit/1e046990c0941587d1d2d9a9e47766274520fe64))
* **sandbox:** keep recoverable turn interruptions out of machine failures ([#804](https://github.com/The-Vibe-Company/armada/issues/804)) ([ffb9566](https://github.com/The-Vibe-Company/armada/commit/ffb956603dda9713f9dd4af9bd7965c823b6fd2a))
* **sandbox:** preserve work without python3 ([#797](https://github.com/The-Vibe-Company/armada/issues/797)) ([a6ac03c](https://github.com/The-Vibe-Company/armada/commit/a6ac03c2035238dabbaa1a2f3f8000017aff3e69))
* **sandbox:** recover quiescent Modal stops and close busy admission ([#777](https://github.com/The-Vibe-Company/armada/issues/777)) ([b692fd5](https://github.com/The-Vibe-Company/armada/commit/b692fd5197f8d3d029f12f0e8b02501589134650))
* **server:** classify structured diagnostic log severity ([#796](https://github.com/The-Vibe-Company/armada/issues/796)) ([07a8b2d](https://github.com/The-Vibe-Company/armada/commit/07a8b2df65ab02daaaaabdf5114dd907fd49a25e))

## [2.16.0](https://github.com/The-Vibe-Company/armada/compare/v2.15.0...v2.16.0) (2026-11-10)


### Features

* **api:** expose structured sandbox task outcomes ([#745](https://github.com/The-Vibe-Company/armada/issues/745)) ([7b26312](https://github.com/The-Vibe-Company/armada/commit/7b26312aa2479503eab99b49689a31019130fa69))
* **ci:** smoke deployed staging through the Armada API ([#744](https://github.com/The-Vibe-Company/armada/issues/744)) ([ddffbd5](https://github.com/The-Vibe-Company/armada/commit/ddffbd506ee534afce4ddb305f915cc025d64141))
* **dashboard:** a fleet board showing every running agent and what it needs ([#748](https://github.com/The-Vibe-Company/armada/issues/748)) ([d9c7258](https://github.com/The-Vibe-Company/armada/commit/d9c72583bbda60bf25dc39df4663dff81aab3baf))
* **ios:** launch a sandbox from the phone ([#753](https://github.com/The-Vibe-Company/armada/issues/753)) ([7d6c70e](https://github.com/The-Vibe-Company/armada/commit/7d6c70e7a4669ef7365d9c663a4e9f2c5e8ad63e))
* **orchestrator:** enable best-effort Boat pairs ([#754](https://github.com/The-Vibe-Company/armada/issues/754)) ([73fcf77](https://github.com/The-Vibe-Company/armada/commit/73fcf77072b5101b5979cfca2d1de9dea089fd16))
* **sandbox:** preserve unpushed work before managed stops ([#747](https://github.com/The-Vibe-Company/armada/issues/747)) ([56fc41b](https://github.com/The-Vibe-Company/armada/commit/56fc41ba05a8db5a2d15559513d555c431b8b235))


### Bug Fixes

* **api:** map unknown provider failures to 502 ([#740](https://github.com/The-Vibe-Company/armada/issues/740)) ([76f46dd](https://github.com/The-Vibe-Company/armada/commit/76f46ddfa88065880a0e545fcb6ebfd58bcd2574))
* **dashboard:** show the credential hint when a turn stops on an expired credential ([#738](https://github.com/The-Vibe-Company/armada/issues/738)) ([85ac509](https://github.com/The-Vibe-Company/armada/commit/85ac5091a9daff6eb29e146d5d1eeae3bdf682c4))
* **orchestrators:** classify checkpoint survivors and native SQL errors ([#733](https://github.com/The-Vibe-Company/armada/issues/733)) ([59cb872](https://github.com/The-Vibe-Company/armada/commit/59cb87299a4a823f4952cb679a6befe4f3ff2cca))
* **orchestrators:** quiesce Modal parents without privileged namespace inspection ([#755](https://github.com/The-Vibe-Company/armada/issues/755)) ([f21d3f1](https://github.com/The-Vibe-Company/armada/commit/f21d3f1f9b7630cead0982a9cf54e5f294cd1892))
* **sandbox:** preserve unpushed work on real Boat sandboxes ([#761](https://github.com/The-Vibe-Company/armada/issues/761)) ([74fea55](https://github.com/The-Vibe-Company/armada/commit/74fea550e0c1f9bfc257e1ad70d053fa41cf81b0))
* **sandbox:** reconcile interrupted launches ([#762](https://github.com/The-Vibe-Company/armada/issues/762)) ([04fd780](https://github.com/The-Vibe-Company/armada/commit/04fd7804439f6cceb48e5d527de0f7f2e8ac34d5))

## [2.15.0](https://github.com/The-Vibe-Company/armada/compare/v2.14.0...v2.15.0) (2026-11-10)


### Features

* **orchestrators:** activate the production Modal Codex runtime ([#722](https://github.com/The-Vibe-Company/armada/issues/722)) ([7615aff](https://github.com/The-Vibe-Company/armada/commit/7615aff7600dbcbd8d7f6e6b8ba93a65e2c42549))


### Bug Fixes

* **api:** forward all orchestrator owner routes through the public proxy ([#726](https://github.com/The-Vibe-Company/armada/issues/726)) ([40d5fd7](https://github.com/The-Vibe-Company/armada/commit/40d5fd797d085382ab679ec93fee234bd14e4870))
* **github:** repair managed runtime process failures ([#721](https://github.com/The-Vibe-Company/armada/issues/721)) ([791a377](https://github.com/The-Vibe-Company/armada/commit/791a37736c945794ba3d0f86cab97b2370c5bda2))
* **orchestrators:** diagnose Modal checkpoint and boot conflicts ([#731](https://github.com/The-Vibe-Company/armada/issues/731)) ([f0cf07b](https://github.com/The-Vibe-Company/armada/commit/f0cf07b3080450f7d36b7440257d08792bf74386))
* **orchestrators:** diagnose silent uncertain create operations ([#724](https://github.com/The-Vibe-Company/armada/issues/724)) ([22faaa7](https://github.com/The-Vibe-Company/armada/commit/22faaa703e7e8b3b30119f4302044e2671428cbf))
* **orchestrators:** recover allocated Modal boot failures ([#725](https://github.com/The-Vibe-Company/armada/issues/725)) ([e64d887](https://github.com/The-Vibe-Company/armada/commit/e64d8878206ba29f3bc53a528e0f19f3284e0bc2))
* **orchestrators:** repair Modal stop checkpoints and create recovery ([#729](https://github.com/The-Vibe-Company/armada/issues/729)) ([5274e48](https://github.com/The-Vibe-Company/armada/commit/5274e48b4bdf2f92c29a32201ddc89ff7e9b7ae8))
* **orchestrators:** settle admitted creates and recover pending parents ([#727](https://github.com/The-Vibe-Company/armada/issues/727)) ([073eab5](https://github.com/The-Vibe-Company/armada/commit/073eab5cf0dd386916db48a855d79729057fd077))

## [2.14.0](https://github.com/The-Vibe-Company/armada/compare/v2.13.0...v2.14.0) (2026-11-09)


### Features

* **auth:** support native subscription connections and renewal ([#677](https://github.com/The-Vibe-Company/armada/issues/677)) ([e2987f2](https://github.com/The-Vibe-Company/armada/commit/e2987f236ebc7e62eb4b1703ccf0643bcd2ec445))
* **chat:** recover legacy workspaces with an explicit account choice ([#666](https://github.com/The-Vibe-Company/armada/issues/666)) ([e5fc554](https://github.com/The-Vibe-Company/armada/commit/e5fc554fd778e021f6c84984e8cee8ac4837ec09))
* **cli:** align sandbox access and connection defaults ([#688](https://github.com/The-Vibe-Company/armada/issues/688)) ([f958b66](https://github.com/The-Vibe-Company/armada/commit/f958b664abc612c3b61bef2e2ac100c8a46b91ec))
* **cli:** expose machine sizing defaults and resource advice ([#686](https://github.com/The-Vibe-Company/armada/issues/686)) ([ecce38b](https://github.com/The-Vibe-Company/armada/commit/ecce38bdc4a3a692a569bf3ab721c5d189af72ea))
* **credentials:** add named model accounts, launch selection and usage cards ([#618](https://github.com/The-Vibe-Company/armada/issues/618)) ([9b3e302](https://github.com/The-Vibe-Company/armada/commit/9b3e30250b824f18fc98f258d4ed23f94f3364e6))
* **dashboard:** create and chat with persistent orchestrators ([#676](https://github.com/The-Vibe-Company/armada/issues/676)) ([cf0f1e1](https://github.com/The-Vibe-Company/armada/commit/cf0f1e14d1f9a2e582886d37cb7d47136fa290e0))
* **dashboard:** replace sandbox visibility choices with organization access ([#700](https://github.com/The-Vibe-Company/armada/issues/700)) ([ce3260d](https://github.com/The-Vibe-Company/armada/commit/ce3260d1bfca804a93545ad28d1e7dc83f9867f7))
* **dashboard:** simplify the sandbox launch experience ([#696](https://github.com/The-Vibe-Company/armada/issues/696)) ([a6d2ace](https://github.com/The-Vibe-Company/armada/commit/a6d2acec147007b90005e93d5cb9dc575f1e32fe))
* **ios:** add API-only ArmadaKit session and orchestrator client ([#694](https://github.com/The-Vibe-Company/armada/issues/694)) ([a3f125f](https://github.com/The-Vibe-Company/armada/commit/a3f125fb58776af31036085337847ab6a69cd20d))
* **ios:** migrate Companion native UI for Armada orchestrators ([#695](https://github.com/The-Vibe-Company/armada/issues/695)) ([fc8410c](https://github.com/The-Vibe-Company/armada/commit/fc8410c41f5412b198f18254926bab391e1e9752))
* **ios:** open a sandbox's conversation from the mobile app ([#713](https://github.com/The-Vibe-Company/armada/issues/713)) ([068bb93](https://github.com/The-Vibe-Company/armada/commit/068bb93e4264b89c762c705a5341cce94d4301c0))
* **ios:** prepare generated project and TestFlight packaging lane ([#698](https://github.com/The-Vibe-Company/armada/issues/698)) ([731e5eb](https://github.com/The-Vibe-Company/armada/commit/731e5ebc475773510e42b02aab1aae5a70418b65))
* **orchestrators:** add child admission and persistent lifecycle management ([#705](https://github.com/The-Vibe-Company/armada/issues/705)) ([0976883](https://github.com/The-Vibe-Company/armada/commit/0976883b70ee3ddedef5f965064bd75a248c5b6e))
* **resources:** persist scoped sandbox sizing evidence and advice ([#672](https://github.com/The-Vibe-Company/armada/issues/672)) ([e7b22fe](https://github.com/The-Vibe-Company/armada/commit/e7b22fe2fef423ecedc56c630c87e0dc8f02fdad))
* **runtime:** add persistent orchestrator runtime ([#704](https://github.com/The-Vibe-Company/armada/issues/704)) ([a7af4a7](https://github.com/The-Vibe-Company/armada/commit/a7af4a73ea2fda586778fe8994b991a6671f5ddf))


### Bug Fixes

* **auth:** make iOS and CLI email sign-in code-only ([#715](https://github.com/The-Vibe-Company/armada/issues/715)) ([df7f126](https://github.com/The-Vibe-Company/armada/commit/df7f12650c1170cf3b16be1e9b22fdae7918f5da))
* **github:** gate managed runtime behind default-off server setting ([#720](https://github.com/The-Vibe-Company/armada/issues/720)) ([a7d63e6](https://github.com/The-Vibe-Company/armada/commit/a7d63e64aa17c827ac2ee9d247458ffb66487df8))
* **github:** renew managed credentials in active sandboxes ([#703](https://github.com/The-Vibe-Company/armada/issues/703)) ([5ae3a07](https://github.com/The-Vibe-Company/armada/commit/5ae3a0723b3e8d7eb92b00d41b28b5126ff3a232))
* **mcp:** attach personal defaults to owner launches ([#684](https://github.com/The-Vibe-Company/armada/issues/684)) ([a59f120](https://github.com/The-Vibe-Company/armada/commit/a59f120ca5338137ef53e33b96039a339ac56fce))

## [2.13.0](https://github.com/The-Vibe-Company/armada/compare/v2.12.0...v2.13.0) (2026-11-09)


### Features

* **cli:** control persistent orchestrators ([#699](https://github.com/The-Vibe-Company/armada/issues/699)) ([8e71861](https://github.com/The-Vibe-Company/armada/commit/8e718618b0ab7372583a6d22f993a1c45080abed))
* **credentials:** add named model accounts and pinned launch bindings ([#612](https://github.com/The-Vibe-Company/armada/issues/612)) ([1eaaf07](https://github.com/The-Vibe-Company/armada/commit/1eaaf07d5fa9b6380587dec79e98453fc09a2ea0))
* **dashboard:** invite teammates and accept organization invitations ([#648](https://github.com/The-Vibe-Company/armada/issues/648)) ([0f3bb22](https://github.com/The-Vibe-Company/armada/commit/0f3bb2232e27ba662df680e1ec695f032aafef28))
* **dashboard:** select machine sizes with repository and golden defaults ([#667](https://github.com/The-Vibe-Company/armada/issues/667)) ([b4bd66f](https://github.com/The-Vibe-Company/armada/commit/b4bd66f286f69d949fbca879c2d40dd5b768b4c2))
* **usage:** expose private native credits and quota telemetry ([#643](https://github.com/The-Vibe-Company/armada/issues/643)) ([4f2ee45](https://github.com/The-Vibe-Company/armada/commit/4f2ee45e729b4b4ab41c0b731a887a89263754b3))


### Bug Fixes

* **auth:** include one-time code in sign-in email ([#701](https://github.com/The-Vibe-Company/armada/issues/701)) ([d0fd39d](https://github.com/The-Vibe-Company/armada/commit/d0fd39d9a277fc6af57a837503b8ca47b6892f35))
* **dashboard:** proxy authenticated machine sizing routes ([#679](https://github.com/The-Vibe-Company/armada/issues/679)) ([5c3b888](https://github.com/The-Vibe-Company/armada/commit/5c3b888590c5355b91a6bc53007c4a2cc28d9687))

## [2.12.0](https://github.com/The-Vibe-Company/armada/compare/v2.11.0...v2.12.0) (2026-11-09)


### Features

* **auth:** add private orchestrator authority foundation ([#673](https://github.com/The-Vibe-Company/armada/issues/673)) ([d748be6](https://github.com/The-Vibe-Company/armada/commit/d748be683c7fb478bc738cda8954332fe72dd97b))
* **cli:** manage organization invitations ([#669](https://github.com/The-Vibe-Company/armada/issues/669)) ([c1501ea](https://github.com/The-Vibe-Company/armada/commit/c1501ea6c60ccd575610b111637b28d787b6f383))
* **dashboard:** identify sandbox providers with compact logos ([#657](https://github.com/The-Vibe-Company/armada/issues/657)) ([6db315f](https://github.com/The-Vibe-Company/armada/commit/6db315f652dc4ccfc8c53aa12e975e6ac1bf5075))
* **dashboard:** show relative sandbox creation times in the viewer timezone ([#644](https://github.com/The-Vibe-Company/armada/issues/644)) ([78884de](https://github.com/The-Vibe-Company/armada/commit/78884de87066851b75e09cbda134606c0a8bc6d7))
* **golden:** retire superseded saved snapshots safely ([#670](https://github.com/The-Vibe-Company/armada/issues/670)) ([5cec116](https://github.com/The-Vibe-Company/armada/commit/5cec1167ebea8e38592fa938fe509cf5c03988a4))
* **orchestrators:** define durable coordinator contract and design ([#650](https://github.com/The-Vibe-Company/armada/issues/650)) ([d152e87](https://github.com/The-Vibe-Company/armada/commit/d152e87accb36b99086c5779f73dfee36a9dea0d))
* **org:** add explicit email invitations and durable delivery ([#649](https://github.com/The-Vibe-Company/armada/issues/649)) ([8010a72](https://github.com/The-Vibe-Company/armada/commit/8010a72bd9227b577b4babbcd4b1a00a99243676))
* **sizing:** add provider machine size policies and launch evidence ([#658](https://github.com/The-Vibe-Company/armada/issues/658)) ([ec3b89d](https://github.com/The-Vibe-Company/armada/commit/ec3b89db5a7cb819b2181c26a84a17e1e99e67c3))


### Bug Fixes

* **dashboard:** distinguish provider API outages from unsupported setup ([#660](https://github.com/The-Vibe-Company/armada/issues/660)) ([c9bf8a5](https://github.com/The-Vibe-Company/armada/commit/c9bf8a5a7add7d7a02ee829e901c90d7e70c2aae))
* **dashboard:** fit the sandbox conversation and its composer to the viewport ([#636](https://github.com/The-Vibe-Company/armada/issues/636)) ([648b8cf](https://github.com/The-Vibe-Company/armada/commit/648b8cfbbd0df1d527cacdb9e3098af934d2d650))
* **modal:** bound native event ingest batches by UTF-8 bytes ([#651](https://github.com/The-Vibe-Company/armada/issues/651)) ([19adc40](https://github.com/The-Vibe-Company/armada/commit/19adc40be502b1b145aa8f4e7c83c924cde90ea0))
* **modal:** finalize owned conformance apps after cleanup ([#671](https://github.com/The-Vibe-Company/armada/issues/671)) ([90b0deb](https://github.com/The-Vibe-Company/armada/commit/90b0debde2ea3e454fd655e5a02a418d65283a23))
* **modal:** preserve numeric durable event cursor order ([#675](https://github.com/The-Vibe-Company/armada/issues/675)) ([1fd430a](https://github.com/The-Vibe-Company/armada/commit/1fd430a500dcaccf95d9d27f0984918f0dab831e))

## [2.11.0](https://github.com/The-Vibe-Company/armada/compare/v2.10.0...v2.11.0) (2026-11-09)


### Features

* **cli:** install manager skills from public GitHub ([#639](https://github.com/The-Vibe-Company/armada/issues/639)) ([9f47264](https://github.com/The-Vibe-Company/armada/commit/9f47264e4c3a9a098906162815a2f1b4949030ba))
* **dashboard:** connect catalog services as named, default-able connections ([#614](https://github.com/The-Vibe-Company/armada/issues/614)) ([58e8a9f](https://github.com/The-Vibe-Company/armada/commit/58e8a9f67ff0917aa6761a16907082a3fa0a7751))
* **dashboard:** turn sandbox logs into a readable conversation ([#616](https://github.com/The-Vibe-Company/armada/issues/616)) ([8abdb4b](https://github.com/The-Vibe-Company/armada/commit/8abdb4b5e9966879710c16b83514bc3dff506aa6))
* **landing:** generate a stronger landing through the full AEOM workflow ([#623](https://github.com/The-Vibe-Company/armada/issues/623)) ([2cb279a](https://github.com/The-Vibe-Company/armada/commit/2cb279a04d1925735942785e381c3e1d2e45a9c3))
* **mcp:** add service catalog and per-instance launch defaults ([#609](https://github.com/The-Vibe-Company/armada/issues/609)) ([c00cb3b](https://github.com/The-Vibe-Company/armada/commit/c00cb3be2f1d919792ea6e92e699aa10dc9d69be))
* **mcp:** configure registered Slack OAuth catalog clients ([#619](https://github.com/The-Vibe-Company/armada/issues/619)) ([c085631](https://github.com/The-Vibe-Company/armada/commit/c085631fd18759138fc86115069bf7b9028b8909))
* **settings:** centralize sandbox provider connections and adapt launch controls ([#615](https://github.com/The-Vibe-Company/armada/issues/615)) ([a76def0](https://github.com/The-Vibe-Company/armada/commit/a76def096c7736352502125b24a9dfcfb62eb721))
* **skills:** add portable Armada manager skill ([#638](https://github.com/The-Vibe-Company/armada/issues/638)) ([a5612ab](https://github.com/The-Vibe-Company/armada/commit/a5612ab5e0654c9e80cafa6a9efe032f69c7f36c))


### Bug Fixes

* **api:** forward authenticated public control routes ([#625](https://github.com/The-Vibe-Company/armada/issues/625)) ([36ebf2e](https://github.com/The-Vibe-Company/armada/commit/36ebf2ed5044d881f86985f707ec1e45e643acb1))
* **dashboard:** show the stopped status in the conversation as soon as the page has it ([#630](https://github.com/The-Vibe-Company/armada/issues/630)) ([56cfafc](https://github.com/The-Vibe-Company/armada/commit/56cfafcd89a183bee1425436100c48349a029cfb))
* **events:** correlate native assistant messages and snapshots ([#608](https://github.com/The-Vibe-Company/armada/issues/608)) ([9018c95](https://github.com/The-Vibe-Company/armada/commit/9018c952228116d2d38e4c2309f1539c0b03f05d))
* **goldens:** report capacity from authoritative backend bindings ([#607](https://github.com/The-Vibe-Company/armada/issues/607)) ([2ab56d0](https://github.com/The-Vibe-Company/armada/commit/2ab56d0f44ffdcb901c0e62a2cf48ca9ff6f85fb))
* **landing:** continue the hero below it, on its night surface and one accent ([#634](https://github.com/The-Vibe-Company/armada/issues/634)) ([9d90d69](https://github.com/The-Vibe-Company/armada/commit/9d90d694c9c25287fd84e9564615af4486ae0ce4))
* **mcp:** serve client metadata behind TLS termination ([#626](https://github.com/The-Vibe-Company/armada/issues/626)) ([405d15a](https://github.com/The-Vibe-Company/armada/commit/405d15a95269b20cc222d042861608503149e4dc))
* **modal:** recover fenced interrupted golden builders ([#637](https://github.com/The-Vibe-Company/armada/issues/637)) ([d79cfed](https://github.com/The-Vibe-Company/armada/commit/d79cfed8d2acd9337a41633d58884795a59853a7))

## [2.10.0](https://github.com/The-Vibe-Company/armada/compare/v2.9.1...v2.10.0) (2026-11-09)


### Features

* **landing:** retell the story below the hero ([#597](https://github.com/The-Vibe-Company/armada/issues/597)) ([501ee88](https://github.com/The-Vibe-Company/armada/commit/501ee885965bb2461e35e619f62feac1e3392299))


### Bug Fixes

* **dashboard:** switch organizations on selection and add favicons ([#596](https://github.com/The-Vibe-Company/armada/issues/596)) ([0d71df9](https://github.com/The-Vibe-Company/armada/commit/0d71df94511e88a9ae045d1f15e9cf0a165624ce))
* **dashboard:** unify organization Boat credential management ([#594](https://github.com/The-Vibe-Company/armada/issues/594)) ([2e70e68](https://github.com/The-Vibe-Company/armada/commit/2e70e68cd44edee36842795bfc91ba461142f9ff))

## [2.9.1](https://github.com/The-Vibe-Company/armada/compare/v2.9.0...v2.9.1) (2026-11-09)


### Bug Fixes

* **auth:** make sandbox registration server-owned ([#591](https://github.com/The-Vibe-Company/armada/issues/591)) ([8525aba](https://github.com/The-Vibe-Company/armada/commit/8525aba33a114331281addeeb04d8da388a3ac75))
* **dashboard:** drop statement_timeout startup param for Supabase pooler in /api/stats ([#582](https://github.com/The-Vibe-Company/armada/issues/582)) ([e720caa](https://github.com/The-Vibe-Company/armada/commit/e720caac447c615fd2bea794f55b7fc8d983470a))
* **dashboard:** restore STATS_TOKEN-guarded GET /api/stats ([#577](https://github.com/The-Vibe-Company/armada/issues/577)) ([d94fce5](https://github.com/The-Vibe-Company/armada/commit/d94fce5edb9c2d4161feda914fbadea87d8d35bb))
* **github:** invalidate reconnect cache and fence profile publication ([#592](https://github.com/The-Vibe-Company/armada/issues/592)) ([e0ff949](https://github.com/The-Vibe-Company/armada/commit/e0ff9492bdbdfdf467a1a373b2d5d88ac85dc7eb))
* **modal:** keep stopped prompt status reads observational ([#590](https://github.com/The-Vibe-Company/armada/issues/590)) ([cc80cec](https://github.com/The-Vibe-Company/armada/commit/cc80cec6a304bffc6eefe513a57d556c20e21602))

## [2.9.0](https://github.com/The-Vibe-Company/armada/compare/v2.8.0...v2.9.0) (2026-11-09)


### Features

* **dashboard:** require provider setup and trim copy ([#580](https://github.com/The-Vibe-Company/armada/issues/580)) ([e57ee84](https://github.com/The-Vibe-Company/armada/commit/e57ee84cc874691fd1f62ed278e57e6714854b89))
* **onboarding:** connect organization sandbox providers ([#578](https://github.com/The-Vibe-Company/armada/issues/578)) ([0e25b31](https://github.com/The-Vibe-Company/armada/commit/0e25b314b42fd127aa87b151c30a156d6768402a))

## [2.8.0](https://github.com/The-Vibe-Company/armada/compare/v2.7.0...v2.8.0) (2026-11-09)


### Features

* **dashboard:** simplify navigation and sandbox management ([#570](https://github.com/The-Vibe-Company/armada/issues/570)) ([fecb5e4](https://github.com/The-Vibe-Company/armada/commit/fecb5e41d73a804809c7ed6ec184d58d197015ee))
* **landing:** restore the original public landing for Armada v2 ([#574](https://github.com/The-Vibe-Company/armada/issues/574)) ([d775ca5](https://github.com/The-Vibe-Company/armada/commit/d775ca505efa201880ebf1b63dcaa17ee6fed7f5))


### Bug Fixes

* **sandbox:** decode PostgreSQL lifecycle generations safely ([#573](https://github.com/The-Vibe-Company/armada/issues/573)) ([76b7fab](https://github.com/The-Vibe-Company/armada/commit/76b7fabae2a54cad27d35e60a4ea9a011b7bbf20))
* **sandbox:** reconcile provider state and enforce saved lifetimes ([#569](https://github.com/The-Vibe-Company/armada/issues/569)) ([55ed877](https://github.com/The-Vibe-Company/armada/commit/55ed877d21b381668d6db93f6e071d6f868147b2))

## [2.7.0](https://github.com/The-Vibe-Company/armada/compare/v2.6.0...v2.7.0) (2026-11-09)


### Features

* **golden:** retire goldens while preserving sandbox history ([#567](https://github.com/The-Vibe-Company/armada/issues/567)) ([1c9549b](https://github.com/The-Vibe-Company/armada/commit/1c9549b3581524cf7f8223ffec59b213a4f0af12))

## [2.6.0](https://github.com/The-Vibe-Company/armada/compare/v2.5.0...v2.6.0) (2026-11-09)


### Features

* **platform:** add Modal sandboxes, MCP connections and CLI parity ([#561](https://github.com/The-Vibe-Company/armada/issues/561)) ([3effe60](https://github.com/The-Vibe-Company/armada/commit/3effe601c52d044ab4a37bdbe11c87c219f0231a)), closes [#508](https://github.com/The-Vibe-Company/armada/issues/508) [#510](https://github.com/The-Vibe-Company/armada/issues/510) [#511](https://github.com/The-Vibe-Company/armada/issues/511) [#512](https://github.com/The-Vibe-Company/armada/issues/512) [#513](https://github.com/The-Vibe-Company/armada/issues/513) [#514](https://github.com/The-Vibe-Company/armada/issues/514) [#519](https://github.com/The-Vibe-Company/armada/issues/519) [#520](https://github.com/The-Vibe-Company/armada/issues/520) [#521](https://github.com/The-Vibe-Company/armada/issues/521) [#522](https://github.com/The-Vibe-Company/armada/issues/522) [#523](https://github.com/The-Vibe-Company/armada/issues/523) [#529](https://github.com/The-Vibe-Company/armada/issues/529) [#556](https://github.com/The-Vibe-Company/armada/issues/556) [#557](https://github.com/The-Vibe-Company/armada/issues/557)

## [2.5.0](https://github.com/The-Vibe-Company/armada/compare/v2.4.0...v2.5.0) (2026-11-09)


### Features

* durable async golden build jobs ([#551](https://github.com/The-Vibe-Company/armada/issues/551)) ([1891460](https://github.com/The-Vibe-Company/armada/commit/18914609a1e3c6435915b3e2e3d86a178986bd31))
* **golden:** async build admission and status ([6005b7f](https://github.com/The-Vibe-Company/armada/commit/6005b7fde909416328615d729aa336541846a69f))


### Bug Fixes

* **cli:** let explicit API deadlines own the fetch budget ([712bc3e](https://github.com/The-Vibe-Company/armada/commit/712bc3ead775a1b715ce142882206069e75c9266))
* **golden:** authorize mutations before provider work ([678e2ee](https://github.com/The-Vibe-Company/armada/commit/678e2eefbd52761de57fb400b37338e434c0161d))
* **golden:** authorize mutations before provider work ([e0dbc21](https://github.com/The-Vibe-Company/armada/commit/e0dbc21167aa209d6d21e4223d94a5a9689685d9))
* **golden:** bind serialized config as text before jsonb parsing ([6d234bb](https://github.com/The-Vibe-Company/armada/commit/6d234bbcfde814aa4f2d3e9e721b0f17d5be62f4))
* **golden:** bind serialized config as text before jsonb parsing ([#558](https://github.com/The-Vibe-Company/armada/issues/558)) ([c9b3322](https://github.com/The-Vibe-Company/armada/commit/c9b3322e046227d95f119f3346a57cbaabd09fe7))
* **golden:** complete production baseline builds ([d25f499](https://github.com/The-Vibe-Company/armada/commit/d25f499186a717a4fd9d140b367d0c15dd78676b))
* **golden:** complete production baseline builds ([d319e5f](https://github.com/The-Vibe-Company/armada/commit/d319e5f174e7e48c958f8d5326dad0ffec643f27))
* **golden:** diagnose fenced publication failures without raw errors ([6cebfce](https://github.com/The-Vibe-Company/armada/commit/6cebfced8916cefe18b4d7c0c15afb2b8f5207ce))
* **golden:** honor Boat scan execution limits ([5548434](https://github.com/The-Vibe-Company/armada/commit/5548434646e14298645f37dd3bd6dab950f1f750))
* **golden:** honor Boat scan execution limits ([d12bdb7](https://github.com/The-Vibe-Company/armada/commit/d12bdb75640cba1de40f842828ddf8832150d5eb))
* **golden:** preserve verified provider snapshot references ([9ab0c1c](https://github.com/The-Vibe-Company/armada/commit/9ab0c1ca16b8a716f543710c2cc4c349a9989aaa))
* **golden:** publish Boat compatibility pointers atomically ([43875ad](https://github.com/The-Vibe-Company/armada/commit/43875adec16f52d1a4747c8b6f8d8a1048c0ce87))
* **golden:** publish Boat compatibility pointers atomically ([#555](https://github.com/The-Vibe-Company/armada/issues/555)) ([1b972f6](https://github.com/The-Vibe-Company/armada/commit/1b972f61c59fbf1b7ec70bf68a1b658e3a62a9bb))
* **golden:** remove disposable Prime image tooling before scan ([77dd4a8](https://github.com/The-Vibe-Company/armada/commit/77dd4a8cd439f8cbf686390ad5ebfee2e8509a1b))
* **golden:** remove disposable Prime image tooling before scan ([#554](https://github.com/The-Vibe-Company/armada/issues/554)) ([b6c972f](https://github.com/The-Vibe-Company/armada/commit/b6c972f66bcda7cdb5b9910eb9d91db5c691b406))
* **golden:** report capacity conflicts as 409 ([6a69088](https://github.com/The-Vibe-Company/armada/commit/6a690880f22251752a3293a92cc0da15736c0d68))
* **golden:** report capacity conflicts as 409 ([01c831e](https://github.com/The-Vibe-Company/armada/commit/01c831e161ed6aaacb5555f93f472e0bc811be72))
* **golden:** retain last-good snapshots during rebuild ([51d2bb6](https://github.com/The-Vibe-Company/armada/commit/51d2bb6f7f43485e89aeb6c7a8f74cac029b176d))
* **golden:** retain last-good snapshots during rebuild ([aa735b5](https://github.com/The-Vibe-Company/armada/commit/aa735b5ad741f09ec37397263100dc1de96c1ee4))
* **golden:** safely bind a canonical Boat golden ([d915fc1](https://github.com/The-Vibe-Company/armada/commit/d915fc13a3c64d6c2320b4b055336770892d0882))
* **golden:** safely bind a canonical Boat golden ([1fbcc28](https://github.com/The-Vibe-Company/armada/commit/1fbcc280e8ae50f78f127d23c6c5a70fc197ca98))
* **golden:** scrub credential residue and redact scan diagnostics ([c3d4d10](https://github.com/The-Vibe-Company/armada/commit/c3d4d1042bca8d6adab5df46efe39b0174e12522))
* **golden:** scrub credential residue and redact scan diagnostics ([#552](https://github.com/The-Vibe-Company/armada/issues/552)) ([a33fb6a](https://github.com/The-Vibe-Company/armada/commit/a33fb6a0cff1d6acfda39a295668cda7410d0f8c))
* **golden:** scrub disposable builder histories before scanning ([b3f9422](https://github.com/The-Vibe-Company/armada/commit/b3f942236e9568ae295edbd6ac9506f8ce6b08b7))
* **golden:** scrub disposable builder histories before scanning ([#553](https://github.com/The-Vibe-Company/armada/issues/553)) ([60ebd23](https://github.com/The-Vibe-Company/armada/commit/60ebd238da5fbeae0ceb6f0e4f41f1219fa55973))

## [2.4.0](https://github.com/The-Vibe-Company/armada/compare/v2.3.0...v2.4.0) (2026-11-08)


### Features

* **dashboard:** manage multi-repo golden and launch workdir ([40f5a6d](https://github.com/The-Vibe-Company/armada/commit/40f5a6db6ec3b3fbc84770d54c7b37758b2c863b))
* **dashboard:** manage multi-repo golden and launch workdir ([fc76b05](https://github.com/The-Vibe-Company/armada/commit/fc76b055851ee24ebd21a6cb9693dc588b811aef))
* **golden:** expose authenticated backend capabilities ([59abcab](https://github.com/The-Vibe-Company/armada/commit/59abcab5d9512eea519f8587003933331171afaf))
* **golden:** expose authenticated backend capabilities ([d725371](https://github.com/The-Vibe-Company/armada/commit/d725371c79f30b68ce6a8b8e852a2baed63cb9f9))


### Bug Fixes

* **dashboard:** read golden capacity from the control API, not the Boat adapter ([f5cbca3](https://github.com/The-Vibe-Company/armada/commit/f5cbca3acbfb7350ad88fe9a5bd39426dcf2827d))
* **goldens:** execute SSH stdin setup through bash ([d68402f](https://github.com/The-Vibe-Company/armada/commit/d68402f2745e8143e9876e76ee15ce3564dfb9f3))
* **launch:** enforce selected repo in native harness session ([3508106](https://github.com/The-Vibe-Company/armada/commit/350810668cbbd0de554ab860af4a03e8ce550053))
* **launch:** enforce selected repo in native harness session ([37e7015](https://github.com/The-Vibe-Company/armada/commit/37e701518fdd78b334b626adb28be3dd851b5190))

## [2.3.0](https://github.com/The-Vibe-Company/armada/compare/v2.2.0...v2.3.0) (2026-11-08)


### Features

* **core:** prepare selected repository cwd during launch ([ee060a1](https://github.com/The-Vibe-Company/armada/commit/ee060a1067a9cf3b738c652249f170afb14f8ccc))
* **launch:** expose selected golden repository across launch surfaces ([e6b48af](https://github.com/The-Vibe-Company/armada/commit/e6b48afdcaddba4d209baee469067c35e51cd36e))
* **launch:** start native agents in selected golden repository ([dee0078](https://github.com/The-Vibe-Company/armada/commit/dee00781c06adf742b182698fdc6375711c2e955))


### Bug Fixes

* **api:** forward CLI and MCP operations through Armada URL ([5e0e001](https://github.com/The-Vibe-Company/armada/commit/5e0e001b4316bf2f3ecc5600a2fcb6d75e6dbcc2))
* **api:** forward sandbox and MCP operations through dashboard origin ([403e38b](https://github.com/The-Vibe-Company/armada/commit/403e38b460337158fe8239c4eff8e8dd913fd9cb))

## [2.2.0](https://github.com/The-Vibe-Company/armada/compare/v2.1.0...v2.2.0) (2026-11-08)


### Features

* **sandboxes:** add provider identity and configurable launch models ([f641d78](https://github.com/The-Vibe-Company/armada/commit/f641d7829b3cb730ddf327cbbc751bd5e837e1a5))
* **sandboxes:** integrate provider identity and model selection with API-only CLI ([6ee1032](https://github.com/The-Vibe-Company/armada/commit/6ee1032210f7fd0ce36b4702f5f6df00522d8795))
* **sandboxes:** reconcile model and provider changes with current API ([216f0ac](https://github.com/The-Vibe-Company/armada/commit/216f0ac72421a6749bc4edef1638370290efc915))


### Bug Fixes

* **api:** allow bearer clients through dashboard middleware ([6573c8e](https://github.com/The-Vibe-Company/armada/commit/6573c8e208071c7318b7b2acfff8b475305de73b))
* **api:** allow bearer clients through dashboard middleware ([7fc6cfd](https://github.com/The-Vibe-Company/armada/commit/7fc6cfd23424e238071fc62182bce9b52f9ddc29))
* **cli:** decode launch API wire dates ([d54df7f](https://github.com/The-Vibe-Company/armada/commit/d54df7f2eafd88095073eeb70865f10c4551c48b))
* **cli:** decode launch API wire dates ([28e0a14](https://github.com/The-Vibe-Company/armada/commit/28e0a14ffcb02a89afb17172fd4b6a7c9f609bfa))
* **cli:** preserve launch wire decoding during model integration ([f40397c](https://github.com/The-Vibe-Company/armada/commit/f40397c10f72b7160d0d65b33523cc896a7ea2b8))
* **logs:** carry API cursor across follow requests ([60957ad](https://github.com/The-Vibe-Company/armada/commit/60957ad1160d1e1c57bd99d05492b60b68f5560f))
* **logs:** carry API cursor across follow requests ([06c1f51](https://github.com/The-Vibe-Company/armada/commit/06c1f515e3f4f04308de7f0d2c43ba96f8d4917d))
* **logs:** drain follow cursors safely ([c1dcc47](https://github.com/The-Vibe-Company/armada/commit/c1dcc47799f4d4066bb38a9686df8c39052d2c7f))
* **logs:** retain API cursor across empty batches ([9e61f41](https://github.com/The-Vibe-Company/armada/commit/9e61f41e5d553f98757a7cf8420e3cc23ec1e964))

## [2.1.0](https://github.com/The-Vibe-Company/armada/compare/v2.0.2...v2.1.0) (2026-11-08)


### Features

* **cli:** add API-backed golden update command ([114e4c4](https://github.com/The-Vibe-Company/armada/commit/114e4c4616d0ffc0980f27e95b39222cf4c85900))
* **cli:** add Armada browser login helper ([ab4dac2](https://github.com/The-Vibe-Company/armada/commit/ab4dac251a7ad736f3d451da9a1ca2767796eb70))
* **cli:** route email login through Armada API ([77f3819](https://github.com/The-Vibe-Company/armada/commit/77f3819e7d1a37061ef40e5be98b8daa2d881ca9))
* **cli:** route token commands through Armada API ([00ef1e3](https://github.com/The-Vibe-Company/armada/commit/00ef1e330dbf03d20b4d38b9bc4c65341bd885b4))
* **cli:** snapshot goldens through Armada API ([362c1a6](https://github.com/The-Vibe-Company/armada/commit/362c1a67b21817d3f7ef29752bb3f59094a0fa85))
* **cli:** use Armada hosted browser login ([b6e3368](https://github.com/The-Vibe-Company/armada/commit/b6e3368323ee0f12ea0490d6450d9d83bf3f51d9))
* **core:** update existing golden builds in place ([c794c76](https://github.com/The-Vibe-Company/armada/commit/c794c76a8043a087d294ebc5b7beb69ff64386af))
* **core:** validate existing golden build context ([2daa11b](https://github.com/The-Vibe-Company/armada/commit/2daa11b6eb5a13e7783e2801025c17d2217b2a38))
* **dashboard:** switch the active organization ([#517](https://github.com/The-Vibe-Company/armada/issues/517)) ([600b3eb](https://github.com/The-Vibe-Company/armada/commit/600b3eb06820eeeb0ab1e7770f6bc9590185c1cb))
* **server:** add golden snapshot API route ([f5ab27f](https://github.com/The-Vibe-Company/armada/commit/f5ab27f7a110ca7fd356ac4f08a2d78532b00799))
* **server:** add hosted browser authorization route ([fce1307](https://github.com/The-Vibe-Company/armada/commit/fce1307a5042506f77a87b4438b98e6d563eebcd))
* **server:** create scoped service tokens over control API ([eea783a](https://github.com/The-Vibe-Company/armada/commit/eea783a4178a37a484e2879f7aee0917ac802668))
* **server:** exchange browser login codes through control API ([9e5b4eb](https://github.com/The-Vibe-Company/armada/commit/9e5b4eb11eb47eb66e5c3b11d8ec9467012aab53))
* **server:** expose golden update control route ([db02f76](https://github.com/The-Vibe-Company/armada/commit/db02f761d5d5b28f39999bdce981f6a83c3abe18))
* **server:** list scoped service tokens over control API ([274ac59](https://github.com/The-Vibe-Company/armada/commit/274ac59d9b409ed19550a6f325f76d12a6d822bc))
* **server:** refresh native sessions through control API ([dd20ca5](https://github.com/The-Vibe-Company/armada/commit/dd20ca5b89a275400458fd8e3ce3816d9c2bd3b7))
* **server:** revoke scoped service tokens over control API ([aeefb6c](https://github.com/The-Vibe-Company/armada/commit/aeefb6c3d93d3963534ee47f129c77bc9a499046))
* **server:** start email login through control API ([16d5757](https://github.com/The-Vibe-Company/armada/commit/16d5757776c59ae605c19fd88568c96506974c4e))
* **server:** verify email login through control API ([935d07f](https://github.com/The-Vibe-Company/armada/commit/935d07ff886b2915145611c39cc7ce8be4efde31))


### Bug Fixes

* **cli:** refresh sessions through Armada API ([10736d6](https://github.com/The-Vibe-Company/armada/commit/10736d6c232a1c1b2ca09a5d6ab2bfe1aa2e7a3e))
* **cli:** reject invalid browser callbacks promptly ([4847d01](https://github.com/The-Vibe-Company/armada/commit/4847d012514a5100b1421b748d576b1de274de34))
* **cli:** ship API-only client and standalone server ([fd35cb9](https://github.com/The-Vibe-Company/armada/commit/fd35cb91cbee8117e62d3a5e598d07e15d71bc2d))
* **cli:** validate API-only auth login fixtures ([19dc9b0](https://github.com/The-Vibe-Company/armada/commit/19dc9b05ece4c361395e52a823b4527ec3584180))
* **core:** constrain golden clone credential helper ([cc25bc6](https://github.com/The-Vibe-Company/armada/commit/cc25bc664356ffb3f860222da6fa23a219108d16))
* **core:** persist provider golden snapshot identifiers ([089f826](https://github.com/The-Vibe-Company/armada/commit/089f82615f1078a62b63e258d81bd719bf870fa6))
* **dashboard:** align control proxy authorization ([a011153](https://github.com/The-Vibe-Company/armada/commit/a01115312e326a514310ffca64f707e4ffdd600f))
* **db:** invoke backend slot routines as caller ([5fb1f6b](https://github.com/The-Vibe-Company/armada/commit/5fb1f6b8b32df2811ad24b88be10b38a9291cae0))
* **server:** scope OAuth token API access ([bd853db](https://github.com/The-Vibe-Company/armada/commit/bd853db9d237220f9e5a1a9e24048809979ae215))

## [2.0.2](https://github.com/The-Vibe-Company/armada/compare/v2.0.1...v2.0.2) (2026-11-08)


### Bug Fixes

* **release:** wait for registry binaries before publishing CLI ([#506](https://github.com/The-Vibe-Company/armada/issues/506)) ([1e3e367](https://github.com/The-Vibe-Company/armada/commit/1e3e367f21eee4b8485ba714e391e509a115189a))

## [2.0.1](https://github.com/The-Vibe-Company/armada/compare/v2.0.0...v2.0.1) (2026-11-08)


### Bug Fixes

* **release:** handle release creation without a following PR ([#503](https://github.com/The-Vibe-Company/armada/issues/503)) ([ab825bc](https://github.com/The-Vibe-Company/armada/commit/ab825bcc6a0084145b6571db2b0399f0f8fc0d70))

## [2.0.0](https://github.com/The-Vibe-Company/armada/compare/v2.0.0-alpha.0...v2.0.0) (2026-11-08)


### Features

* **release:** automate v2 CLI publication with Release Please ([e879baf](https://github.com/The-Vibe-Company/armada/commit/e879baf5cce49a79a728f23917ccb32253bfdaf6))
