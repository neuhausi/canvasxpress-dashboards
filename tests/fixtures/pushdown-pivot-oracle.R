# Oracle for the `pushdown.pivot` step: the same aggregate + pivot computed by
# dplyr and tidyr::pivot_wider() over the pushdown parity base table.
# Regenerate with:  Rscript tests/fixtures/pushdown-pivot-oracle.R
suppressMessages({ library(dplyr); library(tidyr); library(jsonlite) })

fixture_dir <- "tests/fixtures"
base <- fromJSON(file.path(fixture_dir, "pushdown-parity.json"), simplifyVector = FALSE)$base
num <- function(v) vapply(v, function(e) if (is.null(e)) NA_real_ else as.numeric(e), numeric(1))
rows <- tibble(
  id      = unlist(base$y$smps),
  amount  = num(base$y$data[[1]]),
  units   = num(base$y$data[[2]]),
  qty     = num(base$y$data[[3]]),
  region  = unlist(base$x$region),
  product = unlist(base$x$product)
)

# group_by() sorts its groups; the pushdown keeps first-appearance order, so the
# aggregate is put back in the order its keys first appear in the rows.
key_of <- function(d, keys) do.call(paste, c(lapply(keys, function(k) as.character(d[[k]])), sep = "\r"))
agg <- function(keys, ..., from = rows) {
  out <- from %>% group_by(across(all_of(keys))) %>% summarise(..., .groups = "drop")
  out[order(match(key_of(out, keys), unique(key_of(from, keys)))), ]
}
wide <- function(d) list(header = names(d), rows = unname(lapply(seq_len(nrow(d)), function(i) unname(as.list(d[i, ])))))

cases <- list(
  one_measure = list(
    query = list(groupBy = c("region", "product"), measures = list(list(fn = "sum", column = "amount")), pivot = list(column = "product")),
    r = "pivot_wider(names_from = product, values_from = sum_amount, names_sort = TRUE)",
    expected = wide(agg(c("region", "product"), sum_amount = sum(amount)) %>%
      pivot_wider(names_from = product, values_from = sum_amount, names_sort = TRUE))),
  two_measures = list(
    query = list(groupBy = c("region", "product"), measures = list(list(fn = "sum", column = "amount", as = "s"), list(fn = "count", as = "n")), pivot = list(column = "product")),
    r = "pivot_wider(names_from = product, values_from = c(s, n), names_sort = TRUE)",
    expected = wide(agg(c("region", "product"), s = sum(amount), n = n()) %>%
      pivot_wider(names_from = product, values_from = c(s, n), names_sort = TRUE))),
  fill_zero = list(
    query = list(groupBy = c("region", "product"), measures = list(list(fn = "count", as = "n")), pivot = list(column = "product", fill = 0)),
    r = "pivot_wider(names_from = product, values_from = n, names_sort = TRUE, values_fill = 0)",
    expected = wide(agg(c("region", "product"), n = n()) %>%
      pivot_wider(names_from = product, values_from = n, names_sort = TRUE, values_fill = 0))),
  pivot_first_key = list(
    # A pivot value names a column, and R cannot name a column "": leave the blank region out.
    query = list(groupBy = c("region", "product"), measures = list(list(fn = "avg", column = "amount", as = "m")),
                 where = list(list(column = "region", op = "!=", value = "")), pivot = list(column = "region")),
    r = "filter(region != '') then pivot_wider(names_from = region, values_from = m, names_sort = TRUE)",
    expected = wide(agg(c("region", "product"), m = mean(amount), from = filter(rows, region != "")) %>%
      pivot_wider(names_from = region, values_from = m, names_sort = TRUE))),
  numeric_pivot_values = list(
    query = list(groupBy = c("product", "qty"), measures = list(list(fn = "sum", column = "amount", as = "s")), pivot = list(column = "qty")),
    r = "pivot_wider(names_from = qty, values_from = s, names_sort = TRUE)",
    expected = wide(agg(c("product", "qty"), s = sum(amount)) %>%
      pivot_wider(names_from = qty, values_from = s, names_sort = TRUE)))
)
writeLines(toJSON(list(tidyr = as.character(packageVersion("tidyr")), cases = cases), auto_unbox = TRUE, na = "null", digits = NA, pretty = TRUE),
           file.path(fixture_dir, "pushdown-pivot-oracle.json"))
cat("wrote", length(cases), "cases\n")
