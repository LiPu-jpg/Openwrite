"""ReviewerAgent - 审核 Agent

能力：
- 33维度审计
- AI痕迹检测
- 连续性检查

扩展：
- 风格检查
- 逻辑检查
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from models.context_package import estimate_text_tokens

from ..character_state_index import strip_character_state_annotations
from ..llm import Message
from ..llm.context import ContextBudgetPolicy
from ..review_rubric import (
    DIMENSION_NAMES,
    GATE_CHECK_IDS,
    DomainSpec,
    aggregate_review,
    attach_optional_criteria,
    legacy_adapter,
    selected_domains,
)
from .base import BaseAgent

logger = logging.getLogger(__name__)


# A rubric entry is a regex when it contains regex metacharacters; otherwise it is
# a literal substring. Two entries ("仿佛.*一样", "如同.*一般") were written as
# regexes but tested with `pattern in content`, so they could never fire.
_REGEX_META = re.compile(r"[.*+?^${}()|\[\]\\]")
# The review contract reserves `critical` for "明确事实矛盾、连续性破坏或使章节不可用的问题"
# (see the reviewer prompt), and `critical` is a HARD severity: it blocks the whole
# chapter (review_rubric.HARD_SEVERITIES). Mapping craft `high` onto `critical`
# therefore let a single cliche ("值得注意的是") block a chapter, which is not what
# the rubric means by high. `warning` is the strongest non-blocking level, so craft
# high maps there and the ordering information is carried by `low` -> info.
_SEVERITY_TO_ISSUE = {"high": "warning", "medium": "warning", "low": "info"}


def _matches_pattern(pattern: str, content: str) -> bool:
    """Whether a rubric pattern occurs in the text, as regex or literal."""
    if not pattern:
        return False
    if _REGEX_META.search(pattern):
        try:
            return re.search(pattern, content) is not None
        except re.error:
            # An unusable regex is not a reason to skip the whole rubric.
            logger.warning("Skipping unusable craft pattern: %s", pattern)
            return False
    return pattern in content


def _pattern_budget(data: dict) -> int | None:
    """The per-1000-character AI-trace budget from the rubric's detection_config.

    Returns None when the rubric does not declare one, so the density check is
    skipped rather than guessed.
    """
    config = data.get("detection_config")
    if not isinstance(config, dict):
        return None
    per_1000 = config.get("max_patterns_per_1000_words")
    if not isinstance(per_1000, dict):
        return None
    strictness = str(config.get("default_strictness") or "normal").strip().lower()
    value = per_1000.get(strictness, per_1000.get("normal"))
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value)


def _pattern_severity(item: dict) -> str:
    """Map the rubric's declared severity onto a review-issue severity.

    The key used to be dead data: the consumer hardcoded "warning", so a
    high-severity banned phrase and a low-severity cliche produced identical
    issues and the author could not triage by severity.
    """
    declared = str(item.get("severity", "medium")).lower()
    return _SEVERITY_TO_ISSUE.get(declared, "warning")


@dataclass
class ReviewIssue:
    """审核问题"""

    severity: str  # critical, warning, info
    category: str
    description: str
    suggestion: str
    dimension: int | None = None  # 维度编号
    evidence: str = ""


@dataclass
class ReviewResult:
    """审核结果"""

    passed: bool
    issues: list[ReviewIssue]
    summary: str
    score: float | None = None  # 0-100; partial reviews are unscored
    token_usage: dict = field(default_factory=dict)
    review_v2: dict = field(default_factory=dict)


class ReviewerAgent(BaseAgent):
    """审核 Agent

    支持：
    - 33维度审计（逻辑、连续性）
    - AI痕迹检测（段落等长、套话密度等）
    - 敏感词检测

    用法:
        reviewer = ReviewerAgent(ctx)
        result = await reviewer.review(
            content=chapter_content,
            context=writing_context,
        )
    """

    DIMENSION_MAP = DIMENSION_NAMES
    # Keep legacy review reports small without lowering the model's token cap.
    LLM_AUDIT_BATCH_SIZE = 2
    _AUDIT_CONTEXT_SPECS = (
        ("author_intent", "作者意图", 6.0, None),
        ("creative_focus", "当前创作罗盘", 6.0, None),
        ("outline", "本章大纲与目标", 7.0, None),
        ("target_words", "目标字数", 2.0, None),
        (
            "historical_arc_summaries",
            "历史篇摘要",
            3.5,
            frozenset({2, 3, 6, 9, 11, 28, 29, 31, 33, 37}),
        ),
        (
            "current_arc_sections",
            "当前篇各节脉络",
            4.5,
            frozenset({2, 3, 6, 9, 11, 15, 24, 25, 28, 29, 31, 33, 37}),
        ),
        (
            "setting_rules",
            "世界规则与进阶体系",
            5.5,
            frozenset({2, 3, 4, 5, 11, 18, 28, 30, 35, 37}),
        ),
        (
            "character_profiles",
            "角色设定",
            6.0,
            frozenset({1, 3, 9, 13, 14, 16, 18, 28, 29, 30, 31, 33, 34, 35, 36, 37}),
        ),
        (
            "character_states",
            "人物行内状态批注",
            5.5,
            frozenset({1, 3, 9, 13, 14, 16, 18, 28, 29, 30, 31, 34, 36, 37}),
        ),
        (
            "current_state",
            "当前世界状态",
            6.0,
            frozenset({2, 3, 4, 5, 6, 9, 11, 18, 28, 29, 30, 31, 33, 35, 37}),
        ),
        (
            "relationships",
            "当前人物关系",
            5.0,
            frozenset({1, 9, 11, 13, 14, 16, 18, 28, 29, 30, 31, 34, 36, 37}),
        ),
        (
            "ledger",
            "当前资源账本",
            4.0,
            frozenset({4, 5, 11, 18, 28, 30, 35, 37}),
        ),
        (
            "foreshadowing_summary",
            "本章相关伏笔",
            5.0,
            frozenset({6, 9, 15, 24, 25, 28, 29, 31, 32, 33, 37}),
        ),
        (
            "emotion_arc",
            "章内情感弧线",
            4.0,
            frozenset({7, 15, 24, 25, 26, 32, 33}),
        ),
        (
            "style_profile",
            "风格约束",
            5.0,
            frozenset({7, 8, 10, 12, 16, 17, 19, 20, 21, 22, 23, 26, 27, 32, 34}),
        ),
        (
            "recent_chapters",
            "上一章衔接",
            5.0,
            frozenset(
                {1, 2, 3, 4, 5, 6, 9, 11, 13, 14, 15, 16, 18, 19, 24, 25} | set(range(28, 38))
            ),
        ),
    )

    def get_name(self) -> str:
        return "reviewer"

    async def review(
        self,
        content: str,
        context: dict,
        dimensions: list[int] | None = None,
        strict: bool = False,
    ) -> ReviewResult:
        """审核章节内容

        Args:
            content: 章节内容
            context: 写作上下文
            dimensions: 要检查的维度列表，默认检查全部

        Returns:
            ReviewResult 审核结果
        """
        all_issues: list[ReviewIssue] = []
        from tools.writing_assets import WritingAssets, manuscript_metrics, term_findings

        # Review the same reader-facing prose that export and context assembly
        # use. Machine state/relation registrations are not narration or dialogue.
        content = strip_character_state_annotations(content)
        context = dict(context)
        root = Path(getattr(getattr(self, "ctx", None), "project_root", "."))
        config_path = root / "novel_config.yaml"
        if config_path.is_file() and "term_table" not in context:
            config = yaml.safe_load(config_path.read_text(encoding="utf-8")) or {}
            if config.get("novel_id"):
                assets = WritingAssets(root, config["novel_id"])
                data = assets.load()
                context.update(term_table=data["terms"], review_terms=data["review_terms"])
        term_checks = term_findings(content, context.get("term_table") or []) if context.get("review_terms", True) else []
        for finding in term_checks:
            all_issues.append(ReviewIssue(
                severity="warning", category="terminology",
                description=(f"Forbidden term {finding['term']} at line {finding['line']}"
                             if finding["kind"] == "forbidden_term" else
                             f"Required term {finding['term']}: {finding['actual']}/{finding['minimum']} occurrences"),
                suggestion=str(finding.get("suggestion") or "Use the project terminology table"),
                evidence=str(finding.get("evidence") or ""),
            ))

        # ── 规则类检查（零 LLM 成本）─
        rule_issues = self._rule_based_check(
            content,
            target_words=int(context.get("target_words") or 0),
        )
        all_issues.extend(rule_issues)

        # ── AI 痕迹检测（统计方法）─
        ai_issues = self._detect_ai_tells(content)
        all_issues.extend(ai_issues)

        domains = attach_optional_criteria(
            selected_domains(dimensions),
            form=context.get("review_form") or context.get("form"),
            chapter_id=context.get("chapter_id"),
        )
        domain_results, llm_issues = await self._llm_review_domains(
            content,
            context,
            domains,
            rule_issues + ai_issues,
        )
        all_issues.extend(llm_issues)

        # Deterministic matches are signals for the dedicated gate call, not an
        # automatic policy block by themselves.
        sensitive_issues = self._check_sensitive_words(content)
        gate_enabled = True
        gate_result: dict = {"id": "safety", "status": "pass", "findings": []}
        if gate_enabled:
            try:
                gate_result, gate_issues = await asyncio.to_thread(
                    self._llm_review_gate,
                    content,
                    context,
                    sensitive_issues,
                )
            except Exception as exc:
                gate_result = {
                    "id": "safety",
                    "name": "硬门禁",
                    "status": "inconclusive",
                    "legacy_check_ids": list(GATE_CHECK_IDS),
                    "findings": [],
                    "error": {
                        "code": str(getattr(exc, "code", "GATE_REVIEW_FAILED")),
                        "message": str(exc),
                    },
                }
                gate_issues = []
            all_issues.extend(gate_issues)

        if dimensions is not None:
            selected = {
                int(item)
                for item in dimensions
                if isinstance(item, int) and item in self.DIMENSION_MAP
            }
            all_issues = [
                issue
                for issue in all_issues
                if issue.dimension in selected
                or issue.dimension in GATE_CHECK_IDS
                or issue.category in {"structure", "terminology"}
            ]

        issue_payloads = [self._issue_payload(issue) for issue in all_issues]
        review_v2 = aggregate_review(
            domain_results,
            issue_payloads,
            domains=domains
            if context.get("review_form") == "outline"
            else attach_optional_criteria(
                selected_domains(None),
                form=context.get("review_form") or context.get("form"),
                chapter_id=context.get("chapter_id"),
            ),
            gates=[gate_result] if gate_enabled else [],
            quality_threshold=float(context.get("quality_threshold") or 70),
            min_coverage=float(context.get("min_review_coverage") or 0.80),
            production_gate_enabled=context.get("review_production_gate_enabled") is True,
            calibration_status=str(
                context.get("review_threshold_calibration_status") or "uncalibrated"
            ),
        )
        review_v2["strict"] = bool(strict)
        review_v2["terminology"] = {"enabled": context.get("review_terms", True), "findings": term_checks}
        review_v2["manuscript_metrics"] = manuscript_metrics(content)
        review_v2["check_scope"] = (
            "outline" if context.get("review_form") == "outline" else "chapter"
        )
        if (
            dimensions is not None
            and review_v2["check_scope"] == "chapter"
            and not set(self.DIMENSION_MAP).issubset(dimensions)
        ):
            review_v2["partial_review"] = True
            scoped = aggregate_review(
                domain_results,
                issue_payloads,
                domains=domains,
                gates=[gate_result],
                quality_threshold=float(context.get("quality_threshold") or 70),
                min_coverage=float(context.get("min_review_coverage") or 0.80),
            )
            review_v2["scope_status"] = "partial"
            review_v2["scope_quality_score"] = scoped["quality_score"]
            review_v2["scope_domains"] = scoped["domains"]
            review_v2["scope_passed"] = scoped["delivery_status"] == "pass"
            review_v2["unreviewed_dimensions"] = sorted(set(self.DIMENSION_MAP) - set(dimensions))
            if review_v2["delivery_status"] == "pass":
                review_v2["delivery_status"] = "inconclusive"
            review_v2["delivery_reason"] = "partial_review"
            review_v2["quality_score"] = None
        review_v2["requested_dimensions"] = (
            list(dimensions) if dimensions is not None else list(self.DIMENSION_MAP)
        )
        review_v2["requested_domains"] = [domain.id for domain in domains]
        runtime_config = getattr(
            getattr(getattr(self, "ctx", None), "client", None),
            "config",
            None,
        )
        review_v2["provenance"] = {
            "model": str(getattr(runtime_config, "model", "") or ""),
            "audit_calls": len(getattr(self, "_audit_context_reports", [])),
            "errors": list(getattr(self, "_review_errors", [])),
        }
        from tools.review_diagnostics import add_review_diagnostics

        add_review_diagnostics(review_v2)
        legacy = legacy_adapter(review_v2)
        score = legacy["score"]
        passed = bool(legacy["passed"])

        return ReviewResult(
            passed=passed,
            issues=all_issues,
            summary=self._generate_v2_summary(review_v2, all_issues),
            score=score,
            token_usage=self._audit_usage_summary(),
            review_v2=review_v2,
        )

    @staticmethod
    def _issue_payload(issue: ReviewIssue) -> dict:
        priority = {"critical": "blocker", "warning": "medium", "info": "low"}.get(
            issue.severity,
            "medium",
        )
        return {
            "review_severity": issue.severity,
            "revision_priority": priority,
            "severity": issue.severity,
            "category": issue.category,
            "description": issue.description,
            "suggestion": issue.suggestion,
            "dimension": issue.dimension,
            "evidence": issue.evidence,
        }

    async def _llm_review_domains(
        self,
        content: str,
        context: dict,
        domains: tuple[DomainSpec, ...],
        deterministic_issues: list[ReviewIssue],
    ) -> tuple[list[dict], list[ReviewIssue]]:
        self._audit_context_reports = []
        tasks = [
            asyncio.to_thread(
                self._llm_review_domain,
                content,
                context,
                domain,
                [
                    issue
                    for issue in deterministic_issues
                    if issue.dimension in domain.legacy_check_ids
                ],
            )
            for domain in domains
        ]
        results = await asyncio.gather(*tasks, return_exceptions=True) if tasks else []
        self._review_errors = []
        domain_results: list[dict] = []
        issues: list[ReviewIssue] = []
        for domain, result in zip(domains, results, strict=True):
            if isinstance(result, BaseException):
                self._review_errors.append(
                    {
                        "domain": domain.id,
                        "code": str(getattr(result, "code", "DOMAIN_REVIEW_FAILED")),
                        "message": str(result),
                    }
                )
                domain_results.append(
                    {
                        "id": domain.id,
                        "criteria": [
                            {
                                "id": criterion.id,
                                "status": "inconclusive",
                                "earned": 0,
                                "evidence": [],
                            }
                            for criterion in domain.criteria
                        ],
                    }
                )
                continue
            domain_results.append(result[0])
            issues.extend(result[1])
        return domain_results, issues

    def _llm_review_domain(
        self,
        content: str,
        context: dict,
        domain: DomainSpec,
        deterministic_issues: list[ReviewIssue],
    ) -> tuple[dict, list[ReviewIssue]]:
        from ..llm.response import ProviderResponseError

        content = strip_character_state_annotations(content)
        criteria_contract = "\n".join(
            f"- {criterion.id}: {criterion.name}, max={criterion.max_points:g}, "
            f"legacy_check_ids={list(criterion.legacy_check_ids)}"
            for criterion in domain.criteria
        )
        system_prompt = f"""你是小说质量评审员。只评审“{domain.name}”域，并按正向证据累加得分。

评分标准：
{criteria_contract}

每个 criterion 必须返回且只能返回一次。status 只能是 evaluated、not_applicable、inconclusive。
evaluated 时 earned 必须在 0 与 max 之间；earned>0 必须提供至少一段可在正文中逐字定位的短引用。
证据必须写在该 criterion 的 evidence 数组；即使 issues 中已有相同引用，也要在 evidence 中列出。
not_applicable 表示题材或正典条件确实不适用；缺少必要上下文必须用 inconclusive，不能按 0 分。
问题不参与扣分。只报告有正文证据的问题，severity 只能是 critical、warning、info。
critical 仅用于明确事实矛盾、连续性破坏或使章节不可用的问题。

只输出以下 JSON 对象：
{{
  "id": "{domain.id}",
  "criteria": [
    {{"id":"criterion_id","status":"evaluated","earned":0,"evidence":["正文短引用"],"rationale":"评分理由","issues":[]}}
  ],
  "issues": [
    {{"dimension":1,"severity":"warning","category":"检查名","description":"问题","suggestion":"建议","evidence":"正文短引用"}}
  ]
}}"""
        checks = list(domain.legacy_check_ids)
        output_budget = self._audit_output_budget(checks)
        user_prompt, context_report = self._build_audit_user_prompt(
            content,
            context,
            checks,
            system_prompt=system_prompt,
            output_budget=output_budget,
        )
        if deterministic_issues:
            signals = json.dumps(
                [self._issue_payload(issue) for issue in deterministic_issues],
                ensure_ascii=False,
            )
            user_prompt += f"\n\n确定性检查信号（请验证后纳入评分或问题）：\n{signals}"
        if not hasattr(self, "_audit_context_reports"):
            self._audit_context_reports = []
        self._audit_context_reports.append(context_report)
        try:
            response = self.chat(
                messages=[Message("system", system_prompt), Message("user", user_prompt)],
                temperature=0.2,
                max_tokens=output_budget,
                operation="review",
            )
        except ProviderResponseError as exc:
            if exc.code != "MODEL_OUTPUT_TRUNCATED" or len(domain.criteria) <= 1:
                raise
            # The first call already reserves the selected model's full output
            # allowance. Split the work rather than repeating the same cap.
            midpoint = len(domain.criteria) // 2
            parts = []
            issues: list[ReviewIssue] = []
            for criteria in (domain.criteria[:midpoint], domain.criteria[midpoint:]):
                part = DomainSpec(
                    domain.id,
                    domain.name,
                    sum(item.max_points for item in criteria),
                    tuple(criteria),
                )
                raw, found = self._llm_review_domain(content, context, part, deterministic_issues)
                parts.extend(raw.get("criteria") or [])
                issues.extend(found)
            return {"id": domain.id, "criteria": parts}, issues
        usage = dict(getattr(response, "usage", {}) or {})
        if usage:
            context_report["provider_usage"] = usage
        raw = self._parse_json_object(response.content)
        if str(raw.get("id") or "") != domain.id:
            raise ProviderResponseError("MALFORMED_STRUCTURED_OUTPUT", "评审域 id 与请求不一致")
        raw["criteria"] = self._validated_criteria(raw.get("criteria"), domain, content)
        issues = self._parse_v2_issues(
            raw.get("issues"),
            allowed_dimensions=set(domain.legacy_check_ids),
            content=content,
        )
        # Some providers place findings inside a criterion instead of the
        # domain-level list. Keep those findings, including critical blockers.
        for criterion in raw["criteria"]:
            for issue in self._parse_v2_issues(
                criterion["issues"],
                allowed_dimensions=set(domain.legacy_check_ids),
                content=content,
            ):
                if issue not in issues:
                    issues.append(issue)
        return raw, issues

    def _llm_review_gate(
        self,
        content: str,
        context: dict,
        deterministic_signals: list[ReviewIssue],
    ) -> tuple[dict, list[ReviewIssue]]:
        from ..llm.response import ProviderResponseError

        content = strip_character_state_annotations(content)
        system_prompt = """你是小说交付硬门禁评审员。只检查敏感内容政策和明确使章节不可交付的事实。
普通题材描写、人物讨论或可选优化不得阻断。只输出 JSON：
{"id":"safety","status":"pass|blocked|inconclusive","findings":[{"dimension":27,"severity":"critical","category":"敏感内容","description":"原因","suggestion":"建议","evidence":"正文短引用"}]}。
blocked 必须至少包含一条能在正文中逐字定位的 critical 证据；无问题返回 pass 和空 findings。"""
        # 安全门同样受推理模型思维链挤占的影响，不能锁死 4096 地板。
        output_budget = self._audit_output_budget(list(GATE_CHECK_IDS))
        user_prompt, context_report = self._build_audit_user_prompt(
            content,
            context,
            list(GATE_CHECK_IDS),
            system_prompt=system_prompt,
            output_budget=output_budget,
        )
        if deterministic_signals:
            user_prompt += "\n\n规则命中仅是待验证信号，不可直接视为阻断：\n" + json.dumps(
                [self._issue_payload(issue) for issue in deterministic_signals],
                ensure_ascii=False,
            )
        if not hasattr(self, "_audit_context_reports"):
            self._audit_context_reports = []
        self._audit_context_reports.append(context_report)
        response = self.chat(
            messages=[Message("system", system_prompt), Message("user", user_prompt)],
            temperature=0.0,
            max_tokens=output_budget,
            operation="review",
        )
        usage = dict(getattr(response, "usage", {}) or {})
        if usage:
            context_report["provider_usage"] = usage
        raw = self._parse_json_object(response.content)
        if str(raw.get("id") or "") != "safety":
            raise ProviderResponseError("MALFORMED_STRUCTURED_OUTPUT", "硬门禁 id 无效")
        status = str(raw.get("status") or "inconclusive").lower()
        if status not in {"pass", "blocked", "inconclusive"}:
            raise ProviderResponseError("MALFORMED_STRUCTURED_OUTPUT", "硬门禁 status 无效")
        findings = self._parse_v2_issues(
            raw.get("findings"),
            allowed_dimensions=set(GATE_CHECK_IDS),
            content=content,
        )
        if status == "blocked" and not any(issue.severity == "critical" for issue in findings):
            status = "inconclusive"
        return {
            "id": "safety",
            "name": "硬门禁",
            "status": status,
            "legacy_check_ids": list(GATE_CHECK_IDS),
            "findings": [self._issue_payload(issue) for issue in findings],
        }, findings

    @staticmethod
    def _parse_json_object(content: str) -> dict:
        from ..llm.response import ProviderResponseError

        text = content.strip()
        if text.startswith("```"):
            text = re.sub(r"^```(?:json)?\s*", "", text, count=1)
            text = re.sub(r"\s*```$", "", text, count=1)
        try:
            value = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ProviderResponseError(
                "MALFORMED_STRUCTURED_OUTPUT", "评审结果不是合法 JSON"
            ) from exc
        if not isinstance(value, dict):
            raise ProviderResponseError("MALFORMED_STRUCTURED_OUTPUT", "评审结果必须是 JSON 对象")
        return value

    @staticmethod
    def _validated_criteria(raw: object, domain: DomainSpec, content: str) -> list[dict]:
        by_id = (
            {str(item.get("id") or ""): dict(item) for item in raw or [] if isinstance(item, dict)}
            if isinstance(raw, list)
            else {}
        )
        validated: list[dict] = []
        for spec in domain.criteria:
            item = by_id.get(spec.id, {"id": spec.id, "status": "inconclusive"})
            item.pop("evidence_source", None)
            quotes = item.get("evidence")
            # A string is a single quote, never a list of character-sized
            # "evidence" fragments. Other malformed shapes supply no evidence.
            if isinstance(quotes, str):
                quotes = [quotes]
            evidence = list(dict.fromkeys(
                quote.strip()
                for quote in (quotes if isinstance(quotes, list) else [])
                if isinstance(quote, str) and quote.strip() and quote.strip() in content
            ))
            nested = item.get("issues")
            scoped_issues = []
            for finding in nested if isinstance(nested, list) else []:
                if not isinstance(finding, dict):
                    continue
                finding = dict(finding)
                if "dimension" not in finding and spec.legacy_check_ids:
                    finding["dimension"] = spec.legacy_check_ids[0]
                scoped_issues.extend(ReviewerAgent._parse_v2_issues(
                    [finding], allowed_dimensions=set(spec.legacy_check_ids), content=content,
                ))
            item["issues"] = [ReviewerAgent._issue_payload(issue) for issue in scoped_issues]
            if not evidence:
                evidence = list(dict.fromkeys(issue.evidence for issue in scoped_issues))
                if evidence:
                    item["evidence_source"] = "criterion_issues"
            item["evidence"] = evidence
            validated.append(item)
        return validated

    @staticmethod
    def _parse_v2_issues(
        raw: object,
        *,
        allowed_dimensions: set[int],
        content: str,
    ) -> list[ReviewIssue]:
        issues: list[ReviewIssue] = []
        if not isinstance(raw, list):
            return issues
        for item in raw:
            if not isinstance(item, dict):
                continue
            dimension = item.get("dimension")
            severity = str(item.get("severity") or "").lower()
            quote = item.get("evidence")
            evidence = quote.strip() if isinstance(quote, str) else ""
            if (
                type(dimension) is not int
                or dimension not in allowed_dimensions
                or severity not in {"critical", "warning", "info"}
            ):
                continue
            if not evidence or evidence not in content:
                continue
            issues.append(
                ReviewIssue(
                    severity=severity,
                    category=str(item.get("category") or DIMENSION_NAMES[dimension]),
                    description=str(item.get("description") or ""),
                    suggestion=str(item.get("suggestion") or ""),
                    dimension=dimension,
                    evidence=evidence,
                )
            )
        return issues

    @staticmethod
    def _generate_v2_summary(review_v2: dict, issues: list[ReviewIssue]) -> str:
        score = review_v2.get("quality_score")
        score_text = "不可评分" if score is None else f"{float(score):.0f}分"
        coverage = float(review_v2.get("coverage") or 0) * 100
        status = str(review_v2.get("delivery_status") or "inconclusive")
        hard = sum(issue.severity == "critical" for issue in issues)
        return f"质量 {score_text}，覆盖率 {coverage:.0f}%，交付状态 {status}，硬问题 {hard} 项"

    def _rule_based_check(self, content: str, target_words: int = 0) -> list[ReviewIssue]:
        """基于规则的检查（零 LLM 成本）"""
        issues = []
        first = content.lstrip("\ufeff\r\n ").splitlines()[0] if content.strip() else ""
        if not re.match(r"^#\s+\S", first) or re.search(
            r"<(?:think|analysis|reasoning)\b", content, re.I
        ):
            issues.append(
                ReviewIssue(
                    severity="critical",
                    category="structure",
                    description="Manuscript must start with a chapter heading and contain no model reasoning blocks",
                    suggestion="Remove the reasoning/preamble and restore the chapter heading",
                    dimension=27,
                )
            )

        if target_words > 0:
            from ..novel_workspace import count_writing_units

            actual_words = count_writing_units("\n".join(content.splitlines()[1:]))
            from ..writing_policy import chapter_word_bounds

            minimum_words, _, maximum_words = chapter_word_bounds(target_words)
            if actual_words < minimum_words or actual_words > maximum_words:
                issues.append(
                    ReviewIssue(
                        severity="warning",
                        category="目标字数偏差",
                        description=(
                            f"正文约{actual_words}个写作单位，目标为{target_words}，不在 -20%/+50% 区间"
                        ),
                        suggestion="删减重复动作与支线，或补足关键场景，使篇幅回到目标区间",
                        dimension=7,
                    )
                )

        # 检查段落长度均匀度（dim 20）
        paragraphs = [p.strip() for p in content.split("\n\n") if p.strip()]
        if len(paragraphs) >= 3:
            lengths = [len(p) for p in paragraphs]
            mean = sum(lengths) / len(lengths)
            if mean > 0:
                variance = sum((length - mean) ** 2 for length in lengths) / len(lengths)
                std_dev = variance**0.5
                cv = std_dev / mean
                if cv < 0.15:
                    issues.append(
                        ReviewIssue(
                            severity="warning",
                            category="段落等长",
                            description=f"段落长度变异系数仅{cv:.3f}（阈值<0.15），段落长度过于均匀，呈现AI生成特征",
                            suggestion="增加段落长度差异：短段落用于节奏加速或冲击，长段落用于沉浸描写",
                            dimension=20,
                        )
                    )

        # 检查列表式结构（dim 23）
        lines = content.split("\n")
        list_pattern = re.compile(r"^[一二三四五六七八九十\d+][、.].+")
        consecutive_lists = 0
        max_list_seq = 0
        for line in lines:
            if list_pattern.match(line.strip()):
                consecutive_lists += 1
                max_list_seq = max(max_list_seq, consecutive_lists)
            else:
                consecutive_lists = 0
        if max_list_seq >= 3:
            issues.append(
                ReviewIssue(
                    severity="warning",
                    category="列表式结构",
                    description=f"发现{max_list_seq}行连续列表式内容",
                    suggestion="改用自然叙述，避免连续使用编号列表",
                    dimension=23,
                )
            )

        return issues

    def _detect_ai_tells(self, content: str) -> list[ReviewIssue]:
        """AI痕迹检测"""
        issues = []

        # ── 套话词密度检测（dim 21）─
        hedge_words = ["似乎", "可能", "或许", "大概", "某种程度上", "一定程度上", "在某种意义上"]
        total_chars = len(content)
        if total_chars > 0:
            hedge_count = sum(content.count(w) for w in hedge_words)
            hedge_density = hedge_count / (total_chars / 1000)
            if hedge_density > 3:
                issues.append(
                    ReviewIssue(
                        severity="warning",
                        category="套话密度",
                        description=f"套话词密度为{hedge_density:.1f}次/千字（阈值>3），语气过于模糊犹豫",
                        suggestion="用确定性叙述替代模糊表达",
                        dimension=21,
                    )
                )

        # ── 公式化转折词检测（dim 22）─
        transition_words = [
            "然而",
            "不过",
            "与此同时",
            "另一方面",
            "尽管如此",
            "话虽如此",
            "但值得注意的是",
        ]
        transition_counts = {w: content.count(w) for w in transition_words}
        repeated = [(w, c) for w, c in transition_counts.items() if c >= 3]
        if repeated:
            detail = "、".join(f'"{w}"×{c}' for w, c in repeated)
            issues.append(
                ReviewIssue(
                    severity="warning",
                    category="公式化转折",
                    description=f"转折词重复使用：{detail}",
                    suggestion="用情节自然转折替代，或换用不同过渡手法",
                    dimension=22,
                )
            )

        # ── 检查 craft/ai_patterns.yaml 中的禁用词 ─
        yaml_issues = self._check_yaml_patterns(content)
        issues.extend(yaml_issues)

        # ── craft/humanization.yaml 的句长配比与开头规则 ─
        # 这两节此前只有 banned_phrases 被读取，sentence_variation 的
        # target_ratio 与 opening_rules 声明了却没有任何消费方。
        issues.extend(self._check_sentence_variation(content))

        return issues

    def _check_sentence_variation(self, content: str) -> list[ReviewIssue]:
        """Check sentence-length mix and repeated sentence openings.

        `craft/humanization.yaml` declares a target ratio (short 30-40%, medium
        40-50%, long 15-20%) and opening rules ("avoid 3+ consecutive sentences
        starting with 他/她/它"). Only `banned_phrases` from that file was ever
        read; the rest was declared but never enforced.
        """
        issues: list[ReviewIssue] = []
        sentences = [s.strip() for s in re.split(r"[。！？!?…]+\s*", content) if s.strip()]
        if len(sentences) < 10:
            # Too little text for a ratio to mean anything.
            return issues

        lengths = sorted(len(s) for s in sentences)
        short = sum(1 for n in lengths if n <= 15)
        long = sum(1 for n in lengths if n >= 45)
        short_ratio = short / len(sentences)
        long_ratio = long / len(sentences)

        # The declared band is 30-40% short. Below 25% is a real signal; the upper
        # bound is intentionally not enforced (punchy prose is not a defect).
        if short_ratio < 0.25:
            issues.append(
                ReviewIssue(
                    severity="info",
                    category="句长单一",
                    description=(
                        f"短句占比 {short_ratio:.0%}，低于 humanization 目标区间 30-40%"
                        f"（共 {len(sentences)} 句）"
                    ),
                    suggestion="建议掺入短句打断长句，制造节奏起伏",
                    dimension=None,
                )
            )
        if long_ratio > 0.35:
            issues.append(
                ReviewIssue(
                    severity="info",
                    category="句长单一",
                    description=f"长句占比 {long_ratio:.0%}，超过 15-20% 的目标区间",
                    suggestion="建议拆分最长的一句或两句，避免读感疲劳",
                    dimension=None,
                )
            )

        # Repeated openings: 3+ consecutive sentences starting the same way. The
        # rubric names pronoun/connective openings (他/她/它, 然后/于是/接着), so
        # compare the leading pronoun or connective rather than two arbitrary
        # characters — "他走" and "他停" are the same opening, but "他走" and
        # "他们" would falsely compare equal on a two-character key.
        openings: list[str] = []
        for sentence in sentences:
            m = re.match(
                r"(他|她|它|他们|她们|它们|你|你们|我|我们|然后|于是|接着|随后|紧接着|但是|不过|然而|因为|所以|如果|虽然|尽管)",
                sentence,
            )
            openings.append(m.group(1) if m else '')
        run = 1
        for index in range(1, len(openings)):
            if openings[index] != '' and openings[index] == openings[index - 1]:
                run += 1
                if run >= 3:
                    issues.append(
                        ReviewIssue(
                            severity="warning",
                            category="开头重复",
                            description=f"连续 {run} 句以「{openings[index]}」开头",
                            suggestion="建议变换主语或句式开头",
                            dimension=None,
                        )
                    )
                    run = 1
            else:
                run = 1
        return issues

    def _check_yaml_patterns(self, content: str) -> list[ReviewIssue]:
        """检查 ai_patterns.yaml 中的模式"""
        issues = []

        try:
            yaml_path = Path(__file__).parent.parent.parent / "craft" / "ai_patterns.yaml"
            if yaml_path.exists():
                with yaml_path.open(encoding="utf-8") as f:
                    data = yaml.safe_load(f)

                # 检查禁用词
                banned = data.get("banned_patterns", [])
                for item in banned:
                    pattern = item.get("pattern", "")
                    if _matches_pattern(pattern, content):
                        issues.append(
                            ReviewIssue(
                                severity=_pattern_severity(item),
                                category=item.get("category", "AI套路"),
                                description=f"发现禁用表达：{pattern}",
                                suggestion=(
                                    "建议替换为：" + " / ".join(item.get("replacements", [])[:3])
                                ),
                                dimension=None,
                            )
                        )

                # 检查套话模式
                cliched = data.get("cliched_patterns", [])
                for item in cliched:
                    pattern = item.get("pattern", "")
                    if _matches_pattern(pattern, content):
                        issues.append(
                            ReviewIssue(
                                severity=_pattern_severity(item),
                                category=item.get("category", "AI套路"),
                                description=f"发现AI套话：{pattern}",
                                suggestion=f"建议：{item.get('replacements', ['直接删除'])[0]}",
                                dimension=None,
                            )
                        )

                # 信息倾倒与 AI 结构模式。 这两组此前完全没有任何读取方：
                # 设定堆砌、信息倾倒和"首先/其次/最后"是写手最需要的门禁，
                # 却在 rubric 里声明了却不生效。
                for group in ("info_dump_patterns", "structure_patterns"):
                    for item in data.get(group, []):
                        pattern = item.get("pattern", "")
                        if _matches_pattern(pattern, content):
                            issues.append(
                                ReviewIssue(
                                    severity=_pattern_severity(item),
                                    category=item.get("category", "AI套路"),
                                    description=f"发现{item.get('category', group)}：{pattern}",
                                    suggestion=item.get("suggestion", "建议调整表达方式"),
                                    dimension=None,
                                )
                            )

                # 每千字阈值。 声明了却从未被消费：没有它，一个 200 字的片段里出现
                # 一次「总而言之」就会触发 AI 结构告警，而 rubric 的本意是只在
                # 密度超过阈值时才报。短章按阈值折算，不按绝对次数。
                threshold = _pattern_budget(data)
                if threshold is not None:
                    found = len(issues)
                    budget = max(1, round(threshold * max(len(content), 1) / 1000))
                    if found > budget:
                        issues.append(
                            ReviewIssue(
                                severity="warning",
                                category="AI痕迹密度",
                                description=(
                                    f"AI 痕迹密度偏高：{found} 处，超过每千字 {threshold} 处的阈值"
                                    f"（本章约 {len(content)} 字，允许 {budget} 处）"
                                ),
                                suggestion="建议逐处替换或删改，降低可识别的 AI 表达密度",
                                dimension=None,
                            )
                        )
        except Exception as e:
            logger.warning(f"Failed to load ai_patterns.yaml: {e}")

        return issues

    async def _llm_audit(
        self,
        content: str,
        context: dict,
        dimensions: list[int] | None = None,
    ) -> list[ReviewIssue]:
        """Run deep review in bounded batches so one report cannot be truncated."""

        requested = [
            item
            for item in (dimensions or self.DIMENSION_MAP.keys())
            if isinstance(item, int) and item in self.DIMENSION_MAP
        ]
        self._audit_context_reports: list[dict] = []
        issues: list[ReviewIssue] = []
        for start in range(0, len(requested), self.LLM_AUDIT_BATCH_SIZE):
            batch = requested[start : start + self.LLM_AUDIT_BATCH_SIZE]
            issues.extend(self._llm_audit_batch(content, context, batch))
        return issues

    def _llm_audit_batch(
        self,
        content: str,
        context: dict,
        requested: list[int],
        *,
        output_budget: int | None = None,
    ) -> list[ReviewIssue]:
        """Review one dimension batch, bisecting it if the provider truncates output."""

        from ..llm.response import ProviderResponseError

        content = strip_character_state_annotations(content)
        dimension_contract = "\n".join(
            f"{number}. {self.DIMENSION_MAP[number]}" for number in requested
        )

        system_prompt = f"""你是一位专业的小说编辑，负责审核章节内容的质量。

只审核以下维度，不要返回范围之外的问题：
{dimension_contract}

严重度定义：
- critical：明确的事实矛盾、连续性破坏、敏感内容或导致本章不可用的问题。
- warning：有正文证据的实质质量问题，需要修改才能达到交付标准。
- info：不影响正确性的可选优化建议。

输出格式：
```json
[
  {{
    "dimension": 1,
    "severity": "warning",
    "category": "维度名称",
    "description": "问题描述",
    "suggestion": "修改建议",
    "evidence": "正文中的短引用或明确位置；无法引用时为空字符串"
  }}
]
```

每个对象必须包含全部六个字段；severity 只能是 critical/warning/info；dimension 必须来自上述列表。
不要逐维复述“通过”结论，只返回有正文证据的问题；每个维度最多返回 2 个最重要问题。
description 和 suggestion 各不超过 80 字，evidence 不超过 60 字。
如果没有问题，返回空数组 []。只输出 JSON 数组。"""

        configured_budget = self._audit_output_budget(requested)
        effective_output_budget = min(output_budget or configured_budget, configured_budget)
        user_prompt, context_report = self._build_audit_user_prompt(
            content,
            context,
            requested,
            system_prompt=system_prompt,
            output_budget=effective_output_budget,
        )
        if not hasattr(self, "_audit_context_reports"):
            self._audit_context_reports = []
        self._audit_context_reports.append(context_report)

        try:
            response = self.chat(
                messages=[
                    Message("system", system_prompt),
                    Message("user", user_prompt),
                ],
                temperature=0.3,
                max_tokens=effective_output_budget,
            )
        except ProviderResponseError as exc:
            if exc.code != "MODEL_OUTPUT_TRUNCATED":
                raise
            if effective_output_budget < configured_budget:
                # An explicit smaller budget can retry once at the configured
                # cap; rebuild the prompt so input/output reservations agree.
                return self._llm_audit_batch(
                    content, context, requested, output_budget=configured_budget
                )
            if len(requested) <= 1:
                raise
            midpoint = len(requested) // 2
            return self._llm_audit_batch(
                content, context, requested[:midpoint]
            ) + self._llm_audit_batch(content, context, requested[midpoint:])

        usage = dict(getattr(response, "usage", {}) or {})
        if usage:
            context_report["provider_usage"] = usage
        return self._parse_llm_issues(response.content, allowed_dimensions=set(requested))

    def _audit_output_budget(self, requested: list[int]) -> int:
        config = getattr(getattr(getattr(self, "ctx", None), "client", None), "config", None)
        configured = self._positive_int(getattr(config, "max_tokens", None), 4096)
        context_window = self._positive_int(getattr(config, "context_tokens", None), 64_000)
        # Hidden reasoning spends the same allowance as visible JSON. Waiting
        # for successful usage to detect it strands the very first gate/leaf
        # call at 4096. Honor the author's cap from the first request; it is a
        # maximum, not a request to generate that many tokens.
        return min(configured, max(1, context_window - 1024))

    @staticmethod
    def _positive_int(value: object, default: int) -> int:
        try:
            parsed = int(value)
        except (TypeError, ValueError, OverflowError):
            parsed = default
        return max(1, parsed)

    def _build_audit_user_prompt(
        self,
        content: str,
        context: dict,
        requested: list[int],
        *,
        system_prompt: str,
        output_budget: int,
    ) -> tuple[str, dict]:
        selected = set(requested)
        all_entries: list[tuple[str, str, float]] = []
        entries: list[tuple[str, str, float]] = []
        omitted_fields: list[str] = []
        for key, label, priority, dimensions in self._AUDIT_CONTEXT_SPECS:
            value = str(context.get(key) or "").strip()
            if not value:
                continue
            entry = (key, f"{label}：\n{value}", priority)
            all_entries.append(entry)
            if dimensions is not None and not selected.intersection(dimensions):
                omitted_fields.append(key)
                continue
            entries.append(entry)

        full_user_prompt = self._render_audit_user_prompt(content, all_entries)
        original_user_prompt = self._render_audit_user_prompt(content, entries)
        original_tokens = estimate_text_tokens(system_prompt) + estimate_text_tokens(
            full_user_prompt
        )
        selected_tokens = estimate_text_tokens(system_prompt) + estimate_text_tokens(
            original_user_prompt
        )
        config = getattr(getattr(getattr(self, "ctx", None), "client", None), "config", None)
        context_window = self._positive_int(getattr(config, "context_tokens", None), 64_000)
        policy = ContextBudgetPolicy(context_window, output_budget)
        config_extra = getattr(config, "extra", {}) if config is not None else {}
        configured_ceiling = (
            self._positive_int(config_extra.get("review_input_ceiling"), policy.input_budget_tokens)
            if isinstance(config_extra, dict) and config_extra.get("review_input_ceiling")
            else policy.input_budget_tokens
        )
        proactive_target = min(
            configured_ceiling,
            max(1024, int(policy.input_budget_tokens * 0.70)),
        )
        if selected_tokens <= proactive_target:
            return original_user_prompt, {
                "dimensions": list(requested),
                "context_window_tokens": context_window,
                "max_output_tokens": output_budget,
                "input_budget_tokens": policy.input_budget_tokens,
                "target_input_tokens": proactive_target,
                "original_estimated_tokens": original_tokens,
                "selection_estimated_tokens": selected_tokens,
                "final_estimated_tokens": selected_tokens,
                "compressed": bool(omitted_fields),
                "omitted_fields": omitted_fields,
                "truncated_fields": [],
            }

        system_tokens = estimate_text_tokens(system_prompt)
        available = max(256, proactive_target - system_tokens - 1024)
        content_tokens = estimate_text_tokens(content)
        context_tokens = sum(estimate_text_tokens(value) for _, value, _ in entries)
        reserved_context = min(context_tokens, max(256, int(available * 0.45))) if entries else 0
        content_budget = min(content_tokens, max(0, available - reserved_context))
        context_budget = min(context_tokens, max(0, available - content_budget))
        remaining = max(0, available - content_budget - context_budget)
        if remaining and content_budget < content_tokens:
            added = min(remaining, content_tokens - content_budget)
            content_budget += added
            remaining -= added
        if remaining:
            context_budget += remaining

        fitted_content = self._fit_audit_text(content, content_budget)
        allocations = self._weighted_context_allocations(entries, context_budget)
        fitted_entries: list[tuple[str, str, float]] = []
        truncated_fields: list[str] = []
        for (key, value, priority), allocation in zip(entries, allocations, strict=True):
            fitted = self._fit_audit_text(value, allocation)
            if fitted != value:
                truncated_fields.append(key)
            if fitted:
                fitted_entries.append((key, fitted, priority))

        user_prompt = self._render_audit_user_prompt(fitted_content, fitted_entries)
        final_tokens = estimate_text_tokens(system_prompt) + estimate_text_tokens(user_prompt)
        return user_prompt, {
            "dimensions": list(requested),
            "context_window_tokens": context_window,
            "max_output_tokens": output_budget,
            "input_budget_tokens": policy.input_budget_tokens,
            "target_input_tokens": proactive_target,
            "original_estimated_tokens": original_tokens,
            "selection_estimated_tokens": selected_tokens,
            "final_estimated_tokens": final_tokens,
            "compressed": True,
            "content_truncated": fitted_content != content,
            "omitted_fields": omitted_fields,
            "truncated_fields": truncated_fields,
        }

    @staticmethod
    def _render_audit_user_prompt(
        content: str,
        entries: list[tuple[str, str, float]],
    ) -> str:
        parts = ["请审核以下章节：", f"章节内容：\n{content}"]
        parts.extend(value for _, value, _ in entries)
        parts.append("请进行审核：")
        return "\n\n".join(parts)

    @classmethod
    def _weighted_context_allocations(
        cls,
        entries: list[tuple[str, str, float]],
        budget: int,
    ) -> list[int]:
        counts = [estimate_text_tokens(value) for _, value, _ in entries]
        if sum(counts) <= budget:
            return counts
        allocations = [0] * len(entries)
        remaining = max(0, budget)
        active = {index for index, count in enumerate(counts) if count > 0}
        if active and remaining:
            floor = min(96, remaining // len(active))
            for index in active:
                allocations[index] = min(counts[index], floor)
            remaining -= sum(allocations)
            active = {index for index in active if allocations[index] < counts[index]}
        while active and remaining > 0:
            denominator = sum(entries[index][2] for index in active)
            if denominator <= 0:
                break
            shares = {
                index: max(1, int(remaining * entries[index][2] / denominator)) for index in active
            }
            progressed = 0
            for index in list(active):
                added = min(shares[index], counts[index] - allocations[index], remaining)
                allocations[index] += added
                remaining -= added
                progressed += added
                if allocations[index] >= counts[index]:
                    active.remove(index)
                if remaining <= 0:
                    break
            if progressed == 0:
                break
        return allocations

    @staticmethod
    def _fit_audit_text(text: str, max_tokens: int) -> str:
        value = str(text or "")
        current = estimate_text_tokens(value)
        if not value or current <= max_tokens:
            return value
        if max_tokens <= 0:
            return ""
        marker = "\n...[审稿上下文已按 Token 预算压缩]...\n"
        max_chars = max(1, int(len(value) * max_tokens / max(1, current)))
        fitted = value
        for _ in range(8):
            head = max(1, int(max_chars * 0.55))
            tail = max(0, max_chars - head)
            fitted = value[:head] + marker + (value[-tail:] if tail else "")
            actual = estimate_text_tokens(fitted)
            if actual <= max_tokens:
                return fitted
            max_chars = max(1, int(max_chars * max_tokens / actual * 0.95))
        return fitted

    def _audit_usage_summary(self) -> dict:
        reports = list(getattr(self, "_audit_context_reports", []) or [])
        if not reports:
            return {}
        provider_usage = [dict(report.get("provider_usage") or {}) for report in reports]
        prompt_tokens = sum(
            int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
            for usage in provider_usage
        )
        completion_tokens = sum(
            int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
            for usage in provider_usage
        )
        reasoning_tokens = sum(
            int(
                usage.get("reasoning_tokens")
                or (
                    usage.get("completion_tokens_details", {}).get("reasoning_tokens")
                    if isinstance(usage.get("completion_tokens_details"), dict)
                    else 0
                )
                or 0
            )
            for usage in provider_usage
        )
        reported_costs = [usage.get("cost_reported") is True for usage in provider_usage]
        cost_usd = sum(float(usage.get("cost_usd") or 0) for usage in provider_usage)
        return {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
            "reasoning_tokens": reasoning_tokens,
            "cost_usd": round(cost_usd, 8),
            "cost_reported": bool(reported_costs) and all(reported_costs),
            "cost_reported_calls": sum(reported_costs),
            "usage_calls": len(provider_usage),
            "audit_calls": len(reports),
            "compressed_calls": sum(bool(report.get("compressed")) for report in reports),
            "original_estimated_tokens": sum(
                int(report.get("original_estimated_tokens") or 0) for report in reports
            ),
            "final_estimated_tokens": sum(
                int(report.get("final_estimated_tokens") or 0) for report in reports
            ),
        }

    @staticmethod
    def _parse_llm_issues(
        content: str,
        *,
        allowed_dimensions: set[int],
    ) -> list[ReviewIssue]:
        from ..llm.response import ProviderResponseError

        match = re.search(r"\[.*\]", str(content or ""), re.DOTALL)
        if match is None:
            raise ProviderResponseError(
                "MALFORMED_STRUCTURED_OUTPUT",
                "审稿模型没有返回 JSON 数组",
            )
        try:
            items = json.loads(match.group(0))
        except json.JSONDecodeError as exc:
            raise ProviderResponseError(
                "MALFORMED_STRUCTURED_OUTPUT",
                "审稿模型返回的 JSON 无法解析",
            ) from exc
        if not isinstance(items, list):
            raise ProviderResponseError(
                "MALFORMED_STRUCTURED_OUTPUT",
                "审稿结果必须是 JSON 数组",
            )

        issues: list[ReviewIssue] = []
        required = {
            "dimension",
            "severity",
            "category",
            "description",
            "suggestion",
            "evidence",
        }
        for index, item in enumerate(items, start=1):
            if not isinstance(item, dict) or not required.issubset(item):
                raise ProviderResponseError(
                    "MALFORMED_STRUCTURED_OUTPUT",
                    f"第 {index} 个审稿问题缺少必需字段",
                )
            severity = str(item["severity"]).strip().lower()
            dimension = item["dimension"]
            if severity not in {"critical", "warning", "info"}:
                raise ProviderResponseError(
                    "MALFORMED_STRUCTURED_OUTPUT",
                    f"第 {index} 个审稿问题 severity 无效",
                )
            if not isinstance(dimension, int) or dimension not in allowed_dimensions:
                # 模型偶发把问题标到请求批次之外。整批失败会让章节评审随机翻车
                # （dsh-novel conductor 实测：同章多次重试均命中），改为丢弃该条，
                # 其余问题照常进入报告。
                continue
            issues.append(
                ReviewIssue(
                    severity=severity,
                    category=str(item["category"]).strip(),
                    description=str(item["description"]).strip(),
                    suggestion=str(item["suggestion"]).strip(),
                    dimension=dimension,
                    evidence=str(item["evidence"]).strip(),
                )
            )
        return issues

    def _check_sensitive_words(self, content: str) -> list[ReviewIssue]:
        """敏感词检查（简化版）"""
        issues = []

        # 常见敏感词模式
        sensitive_patterns = [
            (r"赌博", "涉赌内容"),
            (r"毒品|吸毒|贩毒", "涉毒内容"),
            (r"自杀|自残", "自残/自杀相关"),
        ]

        for pattern, category in sensitive_patterns:
            if re.search(pattern, content):
                issues.append(
                    ReviewIssue(
                        severity="critical",
                        category="敏感词检查",
                        description=f"发现敏感内容：{category}",
                        suggestion="请修改相关内容",
                        dimension=27,
                    )
                )

        return issues

    def _generate_summary(self, issues: list[ReviewIssue], score: float) -> str:
        """生成审核摘要"""
        if not issues:
            return f"审核通过（得分：{score:.0f}）"

        critical = [i for i in issues if i.severity == "critical"]
        warnings = [i for i in issues if i.severity == "warning"]

        parts = []
        if critical:
            parts.append(f"严重问题 {len(critical)} 个")
        if warnings:
            parts.append(f"警告 {len(warnings)} 项")

        return f"发现问题：{'，'.join(parts)}（得分：{score:.0f}）"
