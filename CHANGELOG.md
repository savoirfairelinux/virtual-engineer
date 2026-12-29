# Changelog

## [0.5.0](https://github.com/savoirfairelinux/virtual-engineer/compare/v0.4.0...v0.5.0) (2026-12-29)


### Features

* **admin:** manage MCP servers and agent selections ([60fa5fe](https://github.com/savoirfairelinux/virtual-engineer/commit/60fa5febec76ef04d2a8804d230044f651a48af3))
* **agent-worker:** prepare code tools in review sandboxes ([d81fa0a](https://github.com/savoirfairelinux/virtual-engineer/commit/d81fa0a1a87a32251408c798f5d7a701095b2e1a))
* **agents:** add review code tools option ([8a5a08e](https://github.com/savoirfairelinux/virtual-engineer/commit/8a5a08e9f234de5f7af10acbaf82e64657ce8618))
* **agents:** add review depth option ([9c73461](https://github.com/savoirfairelinux/virtual-engineer/commit/9c7346197969eb1644965db5ee1522ab232ad28d))
* **agents:** give Copilot and Claude agents their MCP servers ([8133d4d](https://github.com/savoirfairelinux/virtual-engineer/commit/8133d4d22e8dd5c4b3548851b3bdb094061534e6))
* **agents:** opt-in switch to disable Copilot's built-in GitHub MCP ([5a084e3](https://github.com/savoirfairelinux/virtual-engineer/commit/5a084e35c64c344c8155112740e71ec5659e047f))
* **review:** brief the reviewer with ranked cross-repository evidence (L3) ([eb343d8](https://github.com/savoirfairelinux/virtual-engineer/commit/eb343d8fa1f96df3907d25ca798dc0008debd73a))
* **review:** discover the system and map its repositories (L0) ([e974782](https://github.com/savoirfairelinux/virtual-engineer/commit/e974782703988902e8ede08a4e96e533c4cfe872))
* **review:** index the contracts a change touches across the system (L1) ([b0405fc](https://github.com/savoirfairelinux/virtual-engineer/commit/b0405fcb79728fd9db154d1ad007380f1966877e))
* **review:** read-only system evidence tools for review agents ([7ed6dc3](https://github.com/savoirfairelinux/virtual-engineer/commit/7ed6dc31b199fc10b81ee673099af723e200ebb6))
* **review:** resolve system revisions for review context (L2) ([531070c](https://github.com/savoirfairelinux/virtual-engineer/commit/531070ce868268e95306a47db6e351f9f332044c))
* **review:** run deep reviews in stages ([a48a827](https://github.com/savoirfairelinux/virtual-engineer/commit/a48a827f77c93c507d4c5c8cbb94dea6aee54fae))
* **review:** verify system citations and quote the cited code ([5654fcb](https://github.com/savoirfairelinux/virtual-engineer/commit/5654fcbf45ae1b16113a4fb35f661b5dd81ee9cb))
* **review:** weight system evidence by the outcomes of earlier findings (L6) ([331ba31](https://github.com/savoirfairelinux/virtual-engineer/commit/331ba31cd67c98ad0e12620c567ac5b425b2f3a4))
* **review:** whole-system review context for multi-repository projects ([b5cff0e](https://github.com/savoirfairelinux/virtual-engineer/commit/b5cff0eeec22c263d21845b71b02027d4bad1400))
* **workspace:** fork review workspaces ([e1fab30](https://github.com/savoirfairelinux/virtual-engineer/commit/e1fab307bd06eb670551f0b2262062040a6cb691))


### Bug Fixes

* **admin:** preserve MCP server selections and forms ([9fb55f6](https://github.com/savoirfairelinux/virtual-engineer/commit/9fb55f650b5edee3ffb351f17c85ef67b56d34b5))
* **admin:** preserve unavailable MCP selections ([46eef52](https://github.com/savoirfairelinux/virtual-engineer/commit/46eef52e562ddd313568f402b39b1ab817ab0ef4))
* **deps:** bump semver and hono past advisories ([1690d45](https://github.com/savoirfairelinux/virtual-engineer/commit/1690d4552bf7c28d784633ee2521e39b2bd9a770))
* **mcp:** enforce review allowlists and conditional updates ([e9e53ad](https://github.com/savoirfairelinux/virtual-engineer/commit/e9e53ad0d1f0d88b4629fcb7b2029eeb854b63bb))
* **orchestrator:** correct system context reviews ([76440b4](https://github.com/savoirfairelinux/virtual-engineer/commit/76440b4584b15215ae083d02258422a4408ca232))
* **orchestrator:** keep work on non-push edits ([3d5c97c](https://github.com/savoirfairelinux/virtual-engineer/commit/3d5c97ca96e2b9709592049882a56bed877b62ce))
* **orchestrator:** preflight all push integrations before publishing ([9173dd4](https://github.com/savoirfairelinux/virtual-engineer/commit/9173dd4e385d836e525a6f6b4eb32938ef1191c0))
* **orchestrator:** preserve deep review context ([5f59587](https://github.com/savoirfairelinux/virtual-engineer/commit/5f59587dc4d204455a254664787d685f53c3c7e9))
* **orchestrator:** retry when push settings go stale before any push ([53f16d2](https://github.com/savoirfairelinux/virtual-engineer/commit/53f16d249c64f56ff1769b2a9238e9006dfa7e24))
* **orchestrator:** return neutral verifier results ([1804337](https://github.com/savoirfairelinux/virtual-engineer/commit/18043375e1b1ebc604ee3055e674f14a0bca13f2))
* **review:** harden deep-review stage failures ([8691912](https://github.com/savoirfairelinux/virtual-engineer/commit/869191212e0e44ba9f88566d64a634b6ef524b22))
* **review:** harden Git history tools ([e606004](https://github.com/savoirfairelinux/virtual-engineer/commit/e606004786a73301b7224b70968db2ab0aba6fca))
* **review:** harden system context against untrusted checkouts ([bb13e9e](https://github.com/savoirfairelinux/virtual-engineer/commit/bb13e9e90afd32e9ae9b36d1c9c3059b6b4fa26b))
* **review:** limit filtered file history ([529181e](https://github.com/savoirfairelinux/virtual-engineer/commit/529181e1156387714852fbdfead33a7d47eaea0a))
* **review:** omit shallow boundaries from file history ([4b6eaad](https://github.com/savoirfairelinux/virtual-engineer/commit/4b6eaad641b8b7da2349a5fe83236b8ccb02ac15))
* **review:** preserve Git history path semantics ([4b2cf9a](https://github.com/savoirfairelinux/virtual-engineer/commit/4b2cf9ac99dfa8af321d03848d2eb3f922b5528f))
* **review:** refresh MCP permissions at sandbox launch ([86b50eb](https://github.com/savoirfairelinux/virtual-engineer/commit/86b50ebe3d181a389a4ac16ca966bd4c45060a31))
* **review:** retain deep-review findings on retry ([0883418](https://github.com/savoirfairelinux/virtual-engineer/commit/0883418bf42e0d4517288e7df58384480b22d08e))
* **review:** use literal pathspecs for file history ([b66120d](https://github.com/savoirfairelinux/virtual-engineer/commit/b66120d5eae9a67fe88ce740daa6921e985a8c54))
* **review:** use target branch for git history tools ([37ab8be](https://github.com/savoirfairelinux/virtual-engineer/commit/37ab8bea8257c4d32db775e42e359a4f404425a6))
* **ssh:** keep generated key files per key version ([5f71cd7](https://github.com/savoirfairelinux/virtual-engineer/commit/5f71cd743b647a570f7831755f52fb355c28defb))
* **vcs:** guard each push against stale integration settings ([250ff29](https://github.com/savoirfairelinux/virtual-engineer/commit/250ff29d62f66e9d5fb4d7be5048ecce25756d70))
* **vcs:** honor the configured push target branch ([0e5d9c9](https://github.com/savoirfairelinux/virtual-engineer/commit/0e5d9c9db2c6a6bbb77ebdc9db7e6a69202bb124))
* **vcs:** honor the configured push target branch ([14844d1](https://github.com/savoirfairelinux/virtual-engineer/commit/14844d10a81b9806afe38adc6d995185752078a6))
* **vcs:** keep commit identity aligned with the prepared checkout ([7b0fdcc](https://github.com/savoirfairelinux/virtual-engineer/commit/7b0fdccf422c55f687380105417b9c2dfd39658c))
* **vcs:** preserve prose in GitHub PR descriptions ([e45ec79](https://github.com/savoirfairelinux/virtual-engineer/commit/e45ec791ccd24c740526c00f9e9b91da101f0da7))
* **vcs:** read PR template blobs without output redaction ([e0ffb30](https://github.com/savoirfairelinux/virtual-engineer/commit/e0ffb3055c02a8109042458adbdc8caf2e239410))
* **vcs:** resolve identity per push target ([55a2d27](https://github.com/savoirfairelinux/virtual-engineer/commit/55a2d27440d3fcf2c4840b07505474fec03dfd57))
* **vcs:** resolve identity per push target ([fba0090](https://github.com/savoirfairelinux/virtual-engineer/commit/fba00907381e7584481a3d510cf7563bb2a27e3a))
* **vcs:** use GitHub pull request templates ([9da3bb1](https://github.com/savoirfairelinux/virtual-engineer/commit/9da3bb191cd27c2a82f20e4ab5b0f293e80aa524))
* **vcs:** use GitHub pull request templates ([ef68ea3](https://github.com/savoirfairelinux/virtual-engineer/commit/ef68ea3ca779625d4cc8ce4fb28afbea74795b41)), closes [#273](https://github.com/savoirfairelinux/virtual-engineer/issues/273)
* **workspace:** harden MCP sandbox lifecycle ([3343f45](https://github.com/savoirfairelinux/virtual-engineer/commit/3343f45a965a88d55375863cebe608a9148ab341))

## [0.4.0](https://github.com/savoirfairelinux/virtual-engineer/compare/v0.3.0...v0.4.0) (2026-12-11)


### Features

* **admin:** audit timestamped update logs ([ae96b34](https://github.com/savoirfairelinux/virtual-engineer/commit/ae96b34ff7e13bde879eee034e05cde1dd72d374))
* **admin:** match task queue search against project name ([e147d54](https://github.com/savoirfairelinux/virtual-engineer/commit/e147d548e0951ebdefaf01012404875d8a942335))
* **admin:** match task queue search against project name ([1c9a706](https://github.com/savoirfairelinux/virtual-engineer/commit/1c9a70635b8cb6527fba9c7dc0707969e2d151ce))
* **connectors:** mark Gerrit review output as AI ([7b6a50e](https://github.com/savoirfairelinux/virtual-engineer/commit/7b6a50e39a68ca60248bc8602b9f2a8e3d7041ea))
* **orchestrator:** drain running task workflows on shutdown ([5ebf364](https://github.com/savoirfairelinux/virtual-engineer/commit/5ebf3643e064674f1a7e730307d53e6d554e4f3c))
* update deployments from release images ([c81cc31](https://github.com/savoirfairelinux/virtual-engineer/commit/c81cc3196c2e5246aa33860b9a8e1ae7442dc43e))


### Bug Fixes

* **admin:** bound copy scan and ambiguous resume ([7c7fbc3](https://github.com/savoirfairelinux/virtual-engineer/commit/7c7fbc31b7a29a0082d5b565adf3ddffb073fbc1))
* **admin:** count mirrored log events once ([180c9ea](https://github.com/savoirfairelinux/virtual-engineer/commit/180c9ea1ada19e56667c0a3a41e121bd622ad682))
* **admin:** guard and bound live log delivery ([22c5927](https://github.com/savoirfairelinux/virtual-engineer/commit/22c59276b7dd6f0f7f350b8a21ee331742b6cbcd))
* **admin:** honor newer stream authorization ([d17e8b6](https://github.com/savoirfairelinux/virtual-engineer/commit/d17e8b64ab25a2a6446eace57354663ea3edbf26))
* **admin:** keep stream status out of log window ([4163b8e](https://github.com/savoirfairelinux/virtual-engineer/commit/4163b8effd477493cd6ed3bd9c2f41e1c868c0f5))
* **admin:** prevent duplicate update requests ([8163c20](https://github.com/savoirfairelinux/virtual-engineer/commit/8163c20afe16f0d56e52e3e79c9384d73eaf2b26))
* **admin:** resume log streams only from buffer ([fcf002a](https://github.com/savoirfairelinux/virtual-engineer/commit/fcf002aa27d72a67959f9d21b9b836f181981aaf))
* **admin:** revalidate SSE authorization ([1aef3b1](https://github.com/savoirfairelinux/virtual-engineer/commit/1aef3b174466cd24dfa602e5840c187fcdf3610d))
* **connectors:** read Gerrit SSH inline comments ([0c0c858](https://github.com/savoirfairelinux/virtual-engineer/commit/0c0c858886d9a7d4af870b1548f449909e8f4e42))
* **deps:** bump cross-spawn and minimatch past new advisories ([67a3734](https://github.com/savoirfairelinux/virtual-engineer/commit/67a3734ea5fe67463d2d3258dc5f41964a85963e))
* **gerrit:** prevent SSH option injection ([31cfd50](https://github.com/savoirfairelinux/virtual-engineer/commit/31cfd50b0381ebfde4e9fc4628e4b8b58eda2768))
* **gerrit:** prevent SSH option injection ([7af44e5](https://github.com/savoirfairelinux/virtual-engineer/commit/7af44e591a991c3c08582a2ed1cd189a5cc4dd1e))
* **gerrit:** propagate REST lookup cancellation ([cd774a9](https://github.com/savoirfairelinux/virtual-engineer/commit/cd774a9f878e90fa5608cea3dae3272da2304dcd))
* **gerrit:** separate patchset replies ([456310f](https://github.com/savoirfairelinux/virtual-engineer/commit/456310f4ac05da6c5370d14b472a2a275a2db308))
* **gerrit:** split inline comment sides ([f95556b](https://github.com/savoirfairelinux/virtual-engineer/commit/f95556b4636ae58cb14d730e3ea23dd863f7aa98))
* **orchestrator:** close shutdown drain gaps ([4f90953](https://github.com/savoirfairelinux/virtual-engineer/commit/4f90953ac0219455de2d2a229fab61fc5c76f588))
* **orchestrator:** dispatch events to every task ([6d61540](https://github.com/savoirfairelinux/virtual-engineer/commit/6d61540880cfe20c08e9ec3146af1b40080d7632))
* **orchestrator:** handle missing GitHub tickets ([3ba5a98](https://github.com/savoirfairelinux/virtual-engineer/commit/3ba5a9846242449b36a6e3aec7bc57a87e37cd21))
* **orchestrator:** poll native hosted reviews ([9a25cc2](https://github.com/savoirfairelinux/virtual-engineer/commit/9a25cc2468e481c888cc54bbbd6aa9fec8c750f2))
* **orchestrator:** preserve feedback on retry ([492588d](https://github.com/savoirfairelinux/virtual-engineer/commit/492588dd353d918e1cdfa6eb462bfa4f433846fe))
* **orchestrator:** reuse Change-Ids per target ([c561ed7](https://github.com/savoirfairelinux/virtual-engineer/commit/c561ed793fc4fd6a7b18b7f6c962787bd71aa680))
* **orchestrator:** scope hosted webhooks by repo ([51c26eb](https://github.com/savoirfairelinux/virtual-engineer/commit/51c26eb7cfc9b8f806a5f53a6d56df394d18a11a))
* **orchestrator:** update all review watchers ([8f14002](https://github.com/savoirfairelinux/virtual-engineer/commit/8f14002a0e090ddfaba76ee2b65e0e16c2d0e458))
* **runtime:** drain before Docker gateway changes ([bc8248f](https://github.com/savoirfairelinux/virtual-engineer/commit/bc8248fdfe7a8155d89eee4eba30225fb1f69fae))
* **state:** keep recorded rows over legacy ids ([8ef21bb](https://github.com/savoirfairelinux/virtual-engineer/commit/8ef21bbb6cbfdfff773bdd3c8b890ac27f2d2daf))
* **updater:** harden update rollback ([00c63f3](https://github.com/savoirfairelinux/virtual-engineer/commit/00c63f3a0739954f9338a0c5d7076b92e167960d))
* **updater:** isolate host update state ([f0acf57](https://github.com/savoirfairelinux/virtual-engineer/commit/f0acf571e1d612690c67865dab3ce2e731bb52db))
* **updater:** preserve localhost health checks ([c6c9832](https://github.com/savoirfairelinux/virtual-engineer/commit/c6c98329ebffa1e256dda204482a6d5eaf110b26))
* **updater:** require running-state verification ([44425dd](https://github.com/savoirfairelinux/virtual-engineer/commit/44425ddf7243f99be8094d66d8d6ef1bc5e978f5))
* **updater:** secure rollback snapshots ([361a9c9](https://github.com/savoirfairelinux/virtual-engineer/commit/361a9c99351ac72fa799c00a6ba696dbb730109e))
* **vcs:** enforce trusted push-target origins ([3c2576b](https://github.com/savoirfairelinux/virtual-engineer/commit/3c2576bb5484e8985662d54140e68bda2aace2dd))
* **vcs:** harden hosted identity repair lookups ([8585804](https://github.com/savoirfairelinux/virtual-engineer/commit/85858049e531f00c8b26a2fca4a8af1b18a27ebd))
* **vcs:** preserve native PR and MR identities ([285654e](https://github.com/savoirfairelinux/virtual-engineer/commit/285654e9e5b947884ed80f52a549cbd89e29b516))
* **vcs:** prove repair branch per repository ([fd972c4](https://github.com/savoirfairelinux/virtual-engineer/commit/fd972c4b67b0146f619271fafc4bdfe0692c2013))
* **workspace:** accept Unicode whitespace in HEAD ([66af644](https://github.com/savoirfairelinux/virtual-engineer/commit/66af644442c5640d57ee1da40e179152c229776b))
* **workspace:** bound HEAD reads and check access ([cefbd43](https://github.com/savoirfairelinux/virtual-engineer/commit/cefbd43c4a109bea5d84659cc8c4d276a7577928))
* **workspace:** harden updater rollback ([452d8c8](https://github.com/savoirfairelinux/virtual-engineer/commit/452d8c8f305ddfd8e35876ee55a18df34cba2522))
* **workspace:** reject shared Git metadata ([5412418](https://github.com/savoirfairelinux/virtual-engineer/commit/5412418050bd28a735b6f657b25265fa2d95e389))
* **workspace:** strip leftover linked worktrees ([80331ec](https://github.com/savoirfairelinux/virtual-engineer/commit/80331ecf60924d65fb051ed8980258417b583037))


### Performance Improvements

* **admin:** bound task log stream replay ([59fa949](https://github.com/savoirfairelinux/virtual-engineer/commit/59fa9490b8111f65202401ebe83b38020aa77558))
* **admin:** defer and bound task log replay ([aa5dc83](https://github.com/savoirfairelinux/virtual-engineer/commit/aa5dc833b68bd3879bb67db9cba1c5d9de43d1c7))
* **admin:** open task logs on demand ([cf9fdee](https://github.com/savoirfairelinux/virtual-engineer/commit/cf9fdeee684b5bd2f14b356d7ab64b3c9165f04e))

## [0.3.0](https://github.com/savoirfairelinux/virtual-engineer/compare/v0.2.0...v0.3.0) (2026-10-29)


### Features

* **admin:** add GitHub bug report form ([e5ef56a](https://github.com/savoirfairelinux/virtual-engineer/commit/e5ef56acced4ce9a9067fda9c39fef72c8555866))
* **admin:** add GitHub issue reporting link ([959673b](https://github.com/savoirfairelinux/virtual-engineer/commit/959673b0d1441a9ff5bd5b003e6c9f448f8f39ba))
* **admin:** add GitHub issue reporting link ([e715388](https://github.com/savoirfairelinux/virtual-engineer/commit/e715388d499d152b311c2e6d92e8170c542d8d17))
* **admin:** add scoped analytics CSV exports ([26142d0](https://github.com/savoirfairelinux/virtual-engineer/commit/26142d00b06c1e08e2e7087f61059c5ad96320e2))
* **admin:** choose branches for review projects ([e787ae8](https://github.com/savoirfairelinux/virtual-engineer/commit/e787ae8c1868417210618d458e90c5ca00a36e55))
* **admin:** export scoped analytics as CSV ([272da55](https://github.com/savoirfairelinux/virtual-engineer/commit/272da559f301b5c13930de6bd9f993f4189cbe70))
* **admin:** keep directory sessions in step with LDAP ([2df61e7](https://github.com/savoirfairelinux/virtual-engineer/commit/2df61e7106b9a70bcd2fc1e8cfcda1b41410091d))
* **admin:** manage LDAP authentication sources ([803fc3e](https://github.com/savoirfairelinux/virtual-engineer/commit/803fc3ea501244c846f1b30491c0d7804fc261e8))
* **admin:** provision directory users and map their groups ([0f3df40](https://github.com/savoirfairelinux/virtual-engineer/commit/0f3df401c3d9322cdac5dbed558dabec9e935e0a))
* **admin:** sign in linked users through LDAP ([bbadb39](https://github.com/savoirfairelinux/virtual-engineer/commit/bbadb3972889ef237ca0e8b4de75aa95f3fd1692))
* **dashboard:** add Authentication config page ([63eca76](https://github.com/savoirfairelinux/virtual-engineer/commit/63eca760d49bb6135389bfc5370e6794aee2e3fa))
* **dashboard:** centralize CSV exports ([c7ec02c](https://github.com/savoirfairelinux/virtual-engineer/commit/c7ec02c9d37d35cc2da3ed98ff04f4f576c4dbd3))
* **dashboard:** combine task queue filters ([a11128b](https://github.com/savoirfairelinux/virtual-engineer/commit/a11128bb1d07062e350383da5f4cc8e98054d772))
* **dashboard:** configure directory session limits ([ea31378](https://github.com/savoirfairelinux/virtual-engineer/commit/ea31378a2e5fc70736010092f84f36e909a69a9b))
* **dashboard:** configure provisioning and group mappings ([17bf25b](https://github.com/savoirfairelinux/virtual-engineer/commit/17bf25b4e1e324011ccf20a81f08418a87e894d5))
* **dashboard:** manage directory users ([fc2087a](https://github.com/savoirfairelinux/virtual-engineer/commit/fc2087a1bfe7d3529d5ebc6caf4bb87a4e5e8633))
* **db:** add auth_sources table ([a6bd257](https://github.com/savoirfairelinux/virtual-engineer/commit/a6bd257e1d78c7c0d1d4a09d464ea0745e999bb7))
* **db:** add directory group mappings and provisioning settings ([cf42e57](https://github.com/savoirfairelinux/virtual-engineer/commit/cf42e57d7010773d09cd48ac040e7efc1fa25912))
* **db:** add session revalidation columns ([07ff838](https://github.com/savoirfairelinux/virtual-engineer/commit/07ff838c9914311c39c7389e33324180fd2227f0))
* **db:** add user_identities table ([955dfd7](https://github.com/savoirfairelinux/virtual-engineer/commit/955dfd7b01f2f6872792bc24f3318a6b15e63dbd))
* **state:** expose when tasks entered their current state ([a63c8a4](https://github.com/savoirfairelinux/virtual-engineer/commit/a63c8a43e87cf7da6f3b6f13c482e8bed61936fb))


### Bug Fixes

* **admin:** address General View review feedback ([19e6bd6](https://github.com/savoirfairelinux/virtual-engineer/commit/19e6bd6f7f6e59658d3eb212dcac95584ab36a61))
* **admin:** align overview, CSV export and task filters on status categories ([67efe8b](https://github.com/savoirfairelinux/virtual-engineer/commit/67efe8b8e37dbfb628e427ca36b5b3d13baf0a21))
* **admin:** keep task queue status chips within their bounds ([9b2de67](https://github.com/savoirfairelinux/virtual-engineer/commit/9b2de67b61c0ff02d9fd1ba123670768100b4ec6))
* **admin:** make General View counters and status categories consistent ([695ad7b](https://github.com/savoirfairelinux/virtual-engineer/commit/695ad7b7e966fb402b0fbffcf2a2dd3d629092cd))
* **admin:** make General View outcome counters consistent ([6c66ae3](https://github.com/savoirfairelinux/virtual-engineer/commit/6c66ae3f52d7ddf0ed492e1554fff9dba5576f72))
* **admin:** reject prefix-only review branches ([10cf0a5](https://github.com/savoirfairelinux/virtual-engineer/commit/10cf0a5f8b16f83082c7a6c68f1219f95ef02507))
* **admin:** surface integration activation failures in provider health ([1ad4a02](https://github.com/savoirfairelinux/virtual-engineer/commit/1ad4a02c4ba718443c49363ed3885b33c426fbcc))
* **agent:** explain context-window overflows ([73e4076](https://github.com/savoirfairelinux/virtual-engineer/commit/73e4076ae3b0a133074443b5b0997cbbeab771f6))
* **agent:** fall back to Copilot auto ([747ed4b](https://github.com/savoirfairelinux/virtual-engineer/commit/747ed4b2c88834813070715eae7af46b31cf2938))
* **agent:** keep fallback on disconnect errors ([cba77c9](https://github.com/savoirfairelinux/virtual-engineer/commit/cba77c92830eaf077ee924ad04b039e808d66db1))
* **dashboard:** add Virtual Engineer favicon ([f732962](https://github.com/savoirfairelinux/virtual-engineer/commit/f7329620e95f238e85a21636d90525f72884f305))
* **deps:** align Zod imports with the native Zod 4 migration from main ([0033d55](https://github.com/savoirfairelinux/virtual-engineer/commit/0033d552a1974c1913a802e8880d8361581d11a3))
* **deps:** bump @hono/node-server override to 2.1.5 in agent-worker ([4fb52e4](https://github.com/savoirfairelinux/virtual-engineer/commit/4fb52e4a43e14645a064b80b83137d802a0fc73d))
* **deps:** bump hono to patch audit advisory ([28bafa4](https://github.com/savoirfairelinux/virtual-engineer/commit/28bafa49bf5306ab6bff4c3e6b30af1f1078c093))
* **deps:** migrate to patched Zod 4 ([5ae316d](https://github.com/savoirfairelinux/virtual-engineer/commit/5ae316d4893a0a89e8c387f991ef724de79ccf87))
* **deps:** upgrade zod to 4.6.7 to resolve audit advisory ([1bd2015](https://github.com/savoirfairelinux/virtual-engineer/commit/1bd201553822df19f26d644faf0a51955db6178b))
* **gerrit:** preserve complete merge reviews ([81b9b14](https://github.com/savoirfairelinux/virtual-engineer/commit/81b9b14781bbc5730bfa96337023a5004ae7e390))
* **gerrit:** review changes on every branch ([8ac3d80](https://github.com/savoirfairelinux/virtual-engineer/commit/8ac3d80e8f676a1c8992a47c960e2d68aa56ff1d))
* **gerrit:** review merges against the auto-merge ([f204e3a](https://github.com/savoirfairelinux/virtual-engineer/commit/f204e3acb08b3e0c20d7aee36392bf725bcbde8d))
* **gerrit:** route lifecycle ids independently ([4bd60cd](https://github.com/savoirfairelinux/virtual-engineer/commit/4bd60cd0119aa697005291630b9e91d391daafe7))
* **gerrit:** trigger reviews by change number ([8216747](https://github.com/savoirfairelinux/virtual-engineer/commit/82167479a7c2bbe02754ecab79ba4878a6576707))
* **github:** tolerate oversized generated files in review diffs ([1c6160d](https://github.com/savoirfairelinux/virtual-engineer/commit/1c6160daaff02a78feea1711886d4a16eb300975))
* **orchestrator:** include UI test helpers ([afeb05f](https://github.com/savoirfairelinux/virtual-engineer/commit/afeb05f7e05dce6aa0ddefb36da7565ff02f9ca6))
* **polling-loop:** key status polls by task ([38afb15](https://github.com/savoirfairelinux/virtual-engineer/commit/38afb15210a49dded5eefe055c7096ba97575796))
* **review:** attach oversized diffs instead of inlining them ([8f8001b](https://github.com/savoirfairelinux/virtual-engineer/commit/8f8001bdcdb5fb91b04b76eb86c4272b38a78e01))
* **review:** avoid duplicate Gerrit review on automatic assignment ([330d222](https://github.com/savoirfairelinux/virtual-engineer/commit/330d222e142611589efeeb96eba189c8be11f9d9))
* **review:** deduplicate Gerrit reviewer-added events from self-assignment ([f60b906](https://github.com/savoirfairelinux/virtual-engineer/commit/f60b9065b72c7c2bdbb3d325b3a3e82448034aa3))
* **review:** enforce review diff budgets ([3257a6b](https://github.com/savoirfairelinux/virtual-engineer/commit/3257a6b6d7bb10458a7c57b66dbb0ad1b2cb7a4d))
* **scripts:** extend Docker-local Keycloak readiness wait ([3c9601f](https://github.com/savoirfairelinux/virtual-engineer/commit/3c9601f671bc6005c5a51940d78a18a33fd54e90))

## [0.2.0](https://github.com/savoirfairelinux/virtual-engineer/compare/v0.1.0...v0.2.0) (2026-10-13)


### Features

* **admin:** report running build version ([d3a82b7](https://github.com/savoirfairelinux/virtual-engineer/commit/d3a82b762ae6f34e0e97b9c3238aec928fe9343d))


### Bug Fixes

* **orchestrator:** refresh build revision ([0d09bdd](https://github.com/savoirfairelinux/virtual-engineer/commit/0d09bdd2933b8124c5b55fffe63f788d465aea8d))
